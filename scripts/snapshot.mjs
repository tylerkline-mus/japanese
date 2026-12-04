// Daily snapshot: records today's WaniKani numbers into data/history.json.
// Runs in GitHub Actions with the WANIKANI_TOKEN repository secret.
import { readFile, writeFile } from "node:fs/promises";
import { timeZoneFor, wkGet, wkGetAll, snapshotRow, previousDayRow, findLeeches, knownKanji, vocabList, lessonsByDay } from "../assets/core.js";

const token = process.env.WANIKANI_TOKEN;
if (!token) {
  console.error("WANIKANI_TOKEN is not set. Add it under Settings → Secrets and variables → Actions.");
  process.exit(1);
}

const config = JSON.parse(await readFile(new URL("../data/config.json", import.meta.url), "utf8"));
config.timeZone = timeZoneFor(config); // follow the travel schedule
const historyPath = new URL("../data/history.json", import.meta.url);

// WaniKani can fail for reasons outside this repo (hibernated account, lapsed subscription,
// revoked token). When it does, keep going so grammar progress and podcasts still sync, and
// report the failure at most once per study day instead of on every hourly run.
let wkError = null;
try {
  const [user, summary, assignments, stats] = await Promise.all([
    wkGet("/user", token),
    wkGet("/summary", token),
    wkGetAll("/assignments?unlocked=true&hidden=false", token),
    wkGetAll("/review_statistics?hidden=false", token),
  ]);

  const row = snapshotRow({ user, summary, assignments, stats }, config.timeZone, new Date());

  let history = [];
  try {
    history = JSON.parse(await readFile(historyPath, "utf8"));
  } catch {}
  const prev = previousDayRow(history, row.date, config.timeZone);
  row.reviewedToday = prev ? Math.max(0, row.meaning[0] - prev.meaning[0]) : null;
  row.burnedToday = prev && prev.srs ? Math.max(0, row.srs.burned - prev.srs.burned) : null;
  row.lessonsToday = lessonsByDay(assignments, config.timeZone).get(row.date) || 0;
  history = history.filter((h) => h.date !== row.date).concat([row]).sort((a, b) => a.date.localeCompare(b.date));
  await writeFile(historyPath, JSON.stringify(history, null, 1) + "\n");
  // What you know right now — read by the weekly lesson writer, which can't reach WaniKani itself.
  const lvl = user.data.level;
  const kanjiSubjects = await wkGetAll(`/subjects?types=kanji&levels=${Array.from({ length: lvl }, (_, i) => i + 1).join(",")}`, token);
  const known = [...knownKanji(assignments, kanjiSubjects)];
  // Every kanji he has started (any stage). Definitions may use these; they can dip below Guru and
  // come back, which shouldn't force rewrites.
  const started = [...knownKanji(assignments, kanjiSubjects, 1)];
  const leech = findLeeches(stats, assignments, 15);
  const leechSubjects = leech.length ? await wkGetAll(`/subjects?ids=${leech.map((l) => l.subject_id).join(",")}`, token) : [];
  const byId = new Map(leechSubjects.map((x) => [x.id, x]));
  const state = {
    updated: new Date().toISOString(),
    level: lvl,
    knownKanji: known.join(""),
    knownKanjiCount: known.length,
    startedKanji: started.join(""),
    leeches: leech
      .map((l) => {
        const x = byId.get(l.subject_id);
        if (!x) return null;
        return {
          characters: x.data.characters || x.data.slug,
          type: l.subject_type,
          meaning: (x.data.meanings || []).find((m) => m.primary)?.meaning || "",
          reading: (x.data.readings || []).find((r) => r.primary)?.reading || "",
          weak: l.weak,
        };
      })
      .filter(Boolean),
  };
  await writeFile(new URL("../data/wk-state.json", import.meta.url), JSON.stringify(state, null, 1) + "\n");

  // Every vocabulary word you've started, with your stage. Read by the hub (word-level
  // "from WaniKani" marks) and by the weekly writer (sentences built from words you know).
  const levelList = Array.from({ length: lvl }, (_, i) => i + 1).join(",");
  const vocabSubjects = await wkGetAll(`/subjects?types=vocabulary,kana_vocabulary&levels=${levelList}`, token);
  const vocab = vocabList(assignments, vocabSubjects);
  await writeFile(
    new URL("../data/wk-vocab.json", import.meta.url),
    JSON.stringify({ updated: new Date().toISOString(), level: lvl, count: vocab.length, guruCount: vocab.filter((v) => v.s >= 5).length, words: vocab }) + "\n"
  );
  console.log(`Vocabulary: ${vocab.length} words started, ${vocab.filter((v) => v.s >= 5).length} at Guru or higher`);

  console.log(`Snapshot ${row.date}: level ${row.level}, queue ${row.queue}, reviewed today ${row.reviewedToday}, burned today ${row.burnedToday}`);
} catch (e) {
  wkError = e.message;
  console.log(`WaniKani not updated: ${wkError}`);
}

// Grammar review progress from the Sheet (via the Apps Script), for the weekly lesson writer.
// Needs the SYNC_KEY secret; skipped quietly if it isn't set.
const syncKey = process.env.SYNC_KEY;
if (config.syncUrl && syncKey) {
  try {
    const res = await fetch(`${config.syncUrl}?action=get&key=${encodeURIComponent(syncKey)}`, { redirect: "follow" });
    const body = await res.json();
    if (!body.ok) throw new Error(body.error || "refused");
    const items = body.items.map((r) => ({
      id: r.id,
      stage: Number(r.stage) || 0,
      due: r.due,
      right: Number(r.right) || 0,
      wrong: Number(r.wrong) || 0,
      seen: r.seen || "",
    }));
    await writeFile(new URL("../data/grammar-progress.json", import.meta.url), JSON.stringify({ updated: new Date().toISOString(), items }, null, 1) + "\n");
    console.log(`Grammar progress: ${items.length} points`);
  } catch (e) {
    console.log(`Grammar progress not updated: ${e.message}`);
  }
} else {
  console.log("Grammar progress skipped (no SYNC_KEY secret).");
}


// Status for the workflow: fail the job (one GitHub email) only on the first WaniKani failure
// of the local day. The date is remembered in data/snapshot-status.json.
const statusPath = new URL("../data/snapshot-status.json", import.meta.url);
let status = {};
try {
  status = JSON.parse(await readFile(statusPath, "utf8"));
} catch {}
const today = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone }).format(new Date());
let notify = false;
if (wkError) {
  notify = status.lastFailureReported !== today;
  status = { ...status, wanikani: "failing", error: wkError, since: status.wanikani === "failing" ? status.since : today, lastFailureReported: notify ? today : status.lastFailureReported };
} else {
  status = { wanikani: "ok", lastOk: today };
}
await writeFile(statusPath, JSON.stringify(status, null, 1) + "\n");
if (process.env.GITHUB_OUTPUT) {
  const { appendFile } = await import("node:fs/promises");
  await appendFile(process.env.GITHUB_OUTPUT, `wk_failed=${!!wkError}\nnotify=${notify}\n`);
}
