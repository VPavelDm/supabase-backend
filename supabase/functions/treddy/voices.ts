// Voices: how a kind of post should look, in the user's own words. They
// belong to the owner, not to one account. The content is versioned, so the
// statistics of an edited voice don't mix with what it was before; removing a
// voice archives it, so its statistics survive it.

import { sql } from "./db.ts";
import { isUUID } from "./mcp-auth.ts";
import {
  APPROVAL,
  type Args,
  batch,
  CHANGES,
  idList,
  optionalText,
  optionalTexts,
  Problems,
  READS,
  type Tool,
  ToolError,
} from "./tool-kit.ts";

const MAX_VOICES = 200;
const MAX_PER_CALL = 30;
const MAX_NAME = 80;
const MAX_TEXT = 8000;
const MAX_SAMPLES = 20;
const MAX_SAMPLE_LENGTH = 6000;

interface VoiceContent {
  instructions: string;
  notes: string;
  templates: string[];
  examples: string[];
}

export async function voicesOf(userID: string, archived = false) {
  return await sql`
    select v.id, v.name, v.current_version as version, vv.instructions, vv.notes, vv.templates,
           vv.examples, v.archived_at
    from treddy.voices v
    join treddy.voice_versions vv on vv.voice_id = v.id and vv.version = v.current_version
    where v.user_id = ${userID} and (${archived} or v.archived_at is null)
    order by v.archived_at nulls first, v.created_at`;
}

async function listVoices(userID: string, args: Args) {
  if (args.voice_id !== undefined) {
    if (!isUUID(args.voice_id)) throw new ToolError("voice_id must be an id from list_voices.");
    const versions = await sql`
      select v.name, v.current_version, v.archived_at, vv.version, vv.instructions, vv.notes,
             vv.templates, vv.examples, vv.created_at
      from treddy.voices v join treddy.voice_versions vv on vv.voice_id = v.id
      where v.id = ${args.voice_id} and v.user_id = ${userID}
      order by vv.version desc`;
    if (versions.length === 0) throw new ToolError("No such voice.");
    return {
      id: args.voice_id,
      name: versions[0].name,
      current_version: versions[0].current_version,
      archived: versions[0].archived_at !== null,
      versions: versions.map(({ name: _, current_version: __, archived_at: ___, ...version }) => version),
    };
  }
  return { voices: await voicesOf(userID, args.include_archived === true) };
}

async function saveVoices(userID: string, args: Args) {
  const items = batch(args, "voices", MAX_PER_CALL);
  const problems = new Problems();
  const existing = await voicesOf(userID, true);
  const byID = new Map(existing.map((voice) => [voice.id as string, voice]));
  const changes = items.map((item, index) => {
    const where = `voice ${index + 1}`;
    const id = item.id === undefined || item.id === null ? null : String(item.id).toLowerCase();
    const current = id ? byID.get(id) : undefined;
    if (id && !current) problems.add(where, "no voice with this id; leave id out to create one");
    if (current?.archived_at) problems.add(where, `"${current.name}" is removed; restore it first`);
    const name = optionalText(item, "name", MAX_NAME, where, problems);
    if (name === "" || (!id && name === undefined)) problems.add(where, "name is required");
    const change = {
      instructions: optionalText(item, "instructions", MAX_TEXT, where, problems),
      notes: optionalText(item, "notes", MAX_TEXT, where, problems),
      templates: optionalTexts(item, "templates", MAX_SAMPLES, MAX_SAMPLE_LENGTH, where, problems),
      examples: optionalTexts(item, "examples", MAX_SAMPLES, MAX_SAMPLE_LENGTH, where, problems),
    };
    if (change.instructions === "" || (!id && change.instructions === undefined)) {
      problems.add(where, "instructions are required");
    }
    return { id, current, name: name ?? (current?.name as string), change };
  });
  const ids = changes.flatMap((change) => change.id ? [change.id] : []);
  if (new Set(ids).size !== ids.length) problems.add("voices", "the same voice is in the list twice");

  // Names as they will be once the whole batch is in.
  const names = new Map<string, string>();
  for (const voice of existing) {
    if (!voice.archived_at && !ids.includes(voice.id)) names.set(voice.name.toLowerCase(), voice.name);
  }
  for (const [index, { name }] of changes.entries()) {
    if (!name) continue;
    if (names.has(name.toLowerCase())) problems.add(`voice ${index + 1}`, `there is already a voice called "${name}"`);
    names.set(name.toLowerCase(), name);
  }
  if (names.size > MAX_VOICES) problems.add("voices", `at most ${MAX_VOICES} voices; remove some first`);
  problems.throwIfAny();

  const saved = await sql.begin(async (tx) => {
    // Swapping two names passes the check above but would trip over the
    // unique index halfway, so renamed voices step aside first.
    for (const { id, current, name } of changes) {
      if (id && current && current.name !== name) {
        await tx`update treddy.voices set name = ${`~${id}`} where id = ${id}`;
      }
    }
    const results = [];
    for (const { id, name, change } of changes) {
      if (!id) {
        const rows = await tx`
          insert into treddy.voices (user_id, name) values (${userID}, ${name}) returning id`;
        await tx`
          insert into treddy.voice_versions (voice_id, version, instructions, notes, templates, examples)
          values (${rows[0].id}, 1, ${change.instructions!}, ${change.notes ?? ""},
                  ${sql.json(change.templates ?? [])}, ${sql.json(change.examples ?? [])})`;
        results.push({ id: rows[0].id, name, version: 1, created: true });
        continue;
      }
      const locked = await tx`
        select v.current_version, vv.instructions, vv.notes, vv.templates, vv.examples
        from treddy.voices v
        join treddy.voice_versions vv on vv.voice_id = v.id and vv.version = v.current_version
        where v.id = ${id} and v.user_id = ${userID}
        for update of v`;
      const before: VoiceContent = {
        instructions: locked[0].instructions,
        notes: locked[0].notes,
        templates: locked[0].templates,
        examples: locked[0].examples,
      };
      const after: VoiceContent = {
        instructions: change.instructions ?? before.instructions,
        notes: change.notes ?? before.notes,
        templates: change.templates ?? before.templates,
        examples: change.examples ?? before.examples,
      };
      // A new name alone doesn't change how posts sound.
      const changed = JSON.stringify(before) !== JSON.stringify(after);
      const version = locked[0].current_version + (changed ? 1 : 0);
      if (changed) {
        await tx`
          insert into treddy.voice_versions (voice_id, version, instructions, notes, templates, examples)
          values (${id}, ${version}, ${after.instructions}, ${after.notes},
                  ${sql.json(after.templates)}, ${sql.json(after.examples)})`;
      }
      await tx`update treddy.voices set name = ${name}, current_version = ${version} where id = ${id}`;
      results.push({ id, name, version, created: false });
    }
    return results;
  });
  return { saved };
}

async function requireVoices(userID: string, ids: string[]) {
  const rows = await sql`
    select id, name, archived_at from treddy.voices where user_id = ${userID} and id = any(${ids}::uuid[])`;
  const missing = ids.filter((id) => !rows.some((row) => row.id === id));
  if (missing.length > 0) throw new ToolError(`Nothing was changed: no voice with id ${missing.join(", ")}.`);
  return rows;
}

async function archiveVoices(userID: string, args: Args) {
  const voices = await requireVoices(userID, idList(args, "voice_ids", MAX_VOICES));
  await sql`
    update treddy.voices set archived_at = coalesce(archived_at, now())
    where user_id = ${userID} and id = any(${voices.map((voice) => voice.id)}::uuid[])`;
  return { removed: voices.map((voice) => voice.name), note: "Their statistics are kept; restore_voices brings them back." };
}

async function restoreVoices(userID: string, args: Args) {
  const voices = await requireVoices(userID, idList(args, "voice_ids", MAX_VOICES));
  const active = await voicesOf(userID);
  const taken = new Set(active.map((voice) => voice.name.toLowerCase()));
  for (const voice of voices) {
    if (!voice.archived_at) continue;
    if (taken.has(voice.name.toLowerCase())) {
      throw new ToolError(`Nothing was changed: another voice is called "${voice.name}" now. Rename that one first.`);
    }
    taken.add(voice.name.toLowerCase());
  }
  await sql`
    update treddy.voices set archived_at = null
    where user_id = ${userID} and id = any(${voices.map((voice) => voice.id)}::uuid[])`;
  return { restored: voices.map((voice) => voice.name) };
}

const VOICE_IDS = {
  type: "object",
  properties: {
    voice_ids: { type: "array", minItems: 1, maxItems: MAX_VOICES, items: { type: "string", format: "uuid" } },
  },
  required: ["voice_ids"],
  additionalProperties: false,
};

export const VOICE_TOOLS: Tool[] = [
  {
    name: "list_voices",
    title: "List voices",
    description: "The user's voices in full: instructions, notes, templates, examples. With voice_id, every " +
      "version that voice has had.",
    inputSchema: {
      type: "object",
      properties: {
        include_archived: { type: "boolean", description: "Also removed voices" },
        voice_id: { type: "string", format: "uuid", description: "One voice, with its earlier versions" },
      },
      additionalProperties: false,
    },
    annotations: READS,
    run: listVoices,
  },
  {
    name: "save_voices",
    title: "Create or edit voices",
    description: APPROVAL + "A voice says how a kind of post should look. An idea is a voice too, e.g. " +
      "\"what if you eat X every day\". Without id a voice is created; with id it is edited, and fields " +
      "you leave out stay as they are. Changed content becomes a new version; earlier ones are kept.",
    inputSchema: {
      type: "object",
      properties: {
        voices: {
          type: "array",
          minItems: 1,
          maxItems: MAX_PER_CALL,
          items: {
            type: "object",
            properties: {
              id: { type: "string", format: "uuid" },
              name: { type: "string", maxLength: MAX_NAME },
              instructions: {
                type: "string",
                maxLength: MAX_TEXT,
                description: "What the post is about and how it is written: idea, tone, language, structure, length",
              },
              notes: { type: "string", maxLength: MAX_TEXT, description: "Anything else worth remembering" },
              templates: {
                type: "array",
                maxItems: MAX_SAMPLES,
                items: { type: "string", maxLength: MAX_SAMPLE_LENGTH },
                description: "Skeletons to fill in",
              },
              examples: {
                type: "array",
                maxItems: MAX_SAMPLES,
                items: { type: "string", maxLength: MAX_SAMPLE_LENGTH },
                description: "Finished posts that sound right",
              },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["voices"],
      additionalProperties: false,
    },
    annotations: CHANGES,
    run: saveVoices,
  },
  {
    name: "archive_voices",
    title: "Remove voices",
    description: APPROVAL + "Removed voices are no longer offered for plans. Their statistics stay.",
    inputSchema: VOICE_IDS,
    annotations: CHANGES,
    run: archiveVoices,
  },
  {
    name: "restore_voices",
    title: "Restore voices",
    description: APPROVAL + "Brings removed voices back.",
    inputSchema: VOICE_IDS,
    annotations: CHANGES,
    run: restoreVoices,
  },
];
