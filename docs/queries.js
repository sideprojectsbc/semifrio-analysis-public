// queries.js: every number on the page comes from one of these SQL strings (shown under each chart).
// `f` is the current filter: { episode: number | null, noMod: boolean }.
import { PEOPLE, sqlString } from './db.js';

const MOD = PEOPLE.find(p => p.moderator).name;
// "WHERE ..." pieces. noMod removes every overlap in which the moderator takes part (on either side).
const epWhere = (f, col = 'episode') => (f.episode === null ? 'TRUE' : `${col} = ${Number(f.episode)}`);
const modWhere = (f, p = '') => (f.noMod ? `AND ${p}starter <> ${sqlString(MOD)} AND ${p}overlapped <> ${sqlString(MOD)}` : '');

// 1. One row per episode, always in two parts: overlaps between panelists, and overlaps in which the moderator takes
//    part (on either side). `per_10min_*` = per 10 minutes of the episode (its clock length, not talking time).
export const episodesSql = () => `
SELECT e.episode, e.length_min, e.rate_min,
       COUNT(o.seconds) FILTER (WHERE o.starter <> ${sqlString(MOD)} AND o.overlapped <> ${sqlString(MOD)})::INTEGER AS n_panel,
       COUNT(o.seconds) FILTER (WHERE o.starter = ${sqlString(MOD)} OR o.overlapped = ${sqlString(MOD)})::INTEGER   AS n_mod,
       ROUND(COUNT(o.seconds) FILTER (WHERE o.starter <> ${sqlString(MOD)} AND o.overlapped <> ${sqlString(MOD)}) / e.rate_min * 10, 1) AS per_10min_panel,
       ROUND(COUNT(o.seconds) FILTER (WHERE o.starter = ${sqlString(MOD)} OR o.overlapped = ${sqlString(MOD)}) / e.rate_min * 10, 1)   AS per_10min_mod,
       ROUND(COUNT(o.seconds) / e.rate_min * 10, 1)                                                                              AS per_10min_all,
       ROUND(COALESCE(SUM(o.overlap_s) FILTER (WHERE o.starter <> ${sqlString(MOD)} AND o.overlapped <> ${sqlString(MOD)}), 0))::INTEGER AS seconds_panel
FROM episodes e
LEFT JOIN overlap_events o ON o.episode = e.episode
GROUP BY e.episode, e.length_min, e.rate_min
ORDER BY e.episode;`;

// 2. One row per person: minutes spoken, overlaps they started / suffered, and both per 10 min of their speaking.
export const peopleSql = f => `
WITH started AS (SELECT starter AS name, COUNT(*) AS n FROM overlap_events
                 WHERE ${epWhere(f)} ${modWhere(f)} GROUP BY 1),
     suffered AS (SELECT overlapped AS name, COUNT(*) AS n FROM overlap_events
                 WHERE ${epWhere(f)} ${modWhere(f)} GROUP BY 1),
     spoken AS (SELECT speaker AS name, SUM(minutes) AS minutes, SUM(turns) AS turns FROM talk_time
                 WHERE ${epWhere(f)} GROUP BY 1)
SELECT p.key, p.name, p.short, p.moderator,
       ROUND(COALESCE(sp.minutes, 0), 1)                          AS minutes,
       COALESCE(sp.turns, 0)::INTEGER                             AS turns,
       COALESCE(s.n, 0)::INTEGER                                  AS started,
       COALESCE(b.n, 0)::INTEGER                                  AS suffered,
       ROUND(COALESCE(s.n, 0) / NULLIF(sp.minutes, 0) * 10, 1)    AS started_per_10min,
       ROUND(COALESCE(b.n, 0) / NULLIF(sp.minutes, 0) * 10, 1)    AS suffered_per_10min
FROM people p
LEFT JOIN started s ON s.name = p.name
LEFT JOIN suffered b ON b.name = p.name
LEFT JOIN spoken sp ON sp.name = p.name
ORDER BY p.ord;`;

// 3. Who talks over whom: starter (row) x overlapped (column).
export const matrixSql = f => `
SELECT starter, overlapped, COUNT(*)::INTEGER AS n FROM overlap_events
WHERE ${epWhere(f)} ${modWhere(f)}
GROUP BY 1, 2;`;

// 4. Each person, episode by episode (the evolution): overlaps started / suffered, as a count and per 10 min of speaking.
export const personEvolutionSql = f => `
WITH s AS (SELECT episode, starter AS name, COUNT(*) AS n FROM overlap_events WHERE TRUE ${modWhere(f)} GROUP BY 1, 2),
     b AS (SELECT episode, overlapped AS name, COUNT(*) AS n FROM overlap_events WHERE TRUE ${modWhere(f)} GROUP BY 1, 2)
SELECT t.episode, p.key, p.name,
       COALESCE(s.n, 0)::INTEGER AS started, COALESCE(b.n, 0)::INTEGER AS suffered,
       ROUND(COALESCE(s.n, 0) / NULLIF(t.minutes, 0) * 10, 1) AS started_per_10min,
       ROUND(COALESCE(b.n, 0) / NULLIF(t.minutes, 0) * 10, 1) AS suffered_per_10min
FROM talk_time t
JOIN people p ON p.name = t.speaker
LEFT JOIN s ON s.episode = t.episode AND s.name = t.speaker
LEFT JOIN b ON b.episode = t.episode AND b.name = t.speaker
ORDER BY t.episode, p.ord;`;

// 5. Timeline: every overlap of one episode (drawn as a tick), and the topics if a topics.csv exists.
export const timelineSql = (ep, f) => `
SELECT seconds, time, starter, overlapped, overlap_s FROM overlap_events
WHERE episode = ${Number(ep)} ${modWhere(f)}
ORDER BY seconds;`;
export const topicsOfEpisodeSql = ep => `
SELECT start_s, end_s, topic FROM topics WHERE episode = ${Number(ep)} ORDER BY start_s;`;

// 6. Topics: minutes each topic lasts in its episode, overlaps inside it, and overlaps per 10 minutes of that topic.
//    One row per topic AND episode (the same person can be a topic in two episodes), labelled "Name (Ep N)".
export const topicsSql = f => `
WITH t AS (SELECT episode, topic, SUM(end_s - start_s) / 60 AS minutes FROM topics WHERE ${epWhere(f)} GROUP BY 1, 2),
     o AS (SELECT t.episode, t.topic, COUNT(*) AS n
           FROM topics t JOIN overlap_events o ON o.episode = t.episode AND o.seconds >= t.start_s AND o.seconds < t.end_s
           WHERE ${epWhere(f, 't.episode')} ${modWhere(f, 'o.')}
           GROUP BY 1, 2)
SELECT t.topic AS name, t.episode, ROUND(t.minutes, 1) AS minutes,
       COALESCE(o.n, 0)::INTEGER AS n, ROUND(COALESCE(o.n, 0) / t.minutes * 10, 1) AS per_10min
FROM t LEFT JOIN o USING (episode, topic)
ORDER BY per_10min DESC;`;

// 7. The event table, with the file to listen to.
export function eventsSql(f) {
  // f.eventEpisode (the table's own episode filter) wins over the page's episode selector
  const w = [f.eventEpisode ? `o.episode = ${Number(f.eventEpisode)}` : epWhere(f, 'o.episode')];
  if (f.noMod) w.push(`o.starter <> ${sqlString(MOD)}`, `o.overlapped <> ${sqlString(MOD)}`);
  if (f.starter) w.push(`o.starter = ${sqlString(f.starter)}`);
  if (f.overlapped) w.push(`o.overlapped = ${sqlString(f.overlapped)}`);
  if (f.minOverlap) w.push(`o.overlap_s >= ${Number(f.minOverlap)}`);
  if (f.maxConf) w.push(`o.confidence < ${Number(f.maxConf)}`);   // review: only the less certain attributions
  return `
SELECT o.episode, o.seconds, o.time, o.starter, o.overlapped, o.overlap_s, o.confidence, e.audio_file
FROM overlap_events o JOIN episodes e USING (episode)
WHERE ${w.join('\n  AND ')}
ORDER BY o.episode, o.seconds
LIMIT 500;`;
}

// The example moment: a checked overlap (ep 5, ~24:47, Castello Branco over Brinca); any panelist overlap if absent.
export const exampleSql = () => `
SELECT o.episode, o.seconds, o.time, o.starter, o.overlapped, o.overlap_s, e.audio_file
FROM overlap_events o JOIN episodes e USING (episode)
WHERE o.starter <> ${sqlString(MOD)} AND o.overlapped <> ${sqlString(MOD)}
ORDER BY (o.episode = 5 AND o.starter = 'Maria Castello Branco' AND o.overlapped = 'Pedro Brinca' AND abs(o.seconds - 1487) < 3) DESC,
         o.overlap_s DESC
LIMIT 1;`;

// The worked example of the methodology: a back-and-forth in episode 2 (about 37:19 to 37:29), shown whatever the switches say.
export const methodExampleSql = () => `
SELECT o.episode, o.seconds, o.time, o.starter, o.overlapped, o.overlap_s, e.audio_file
FROM overlap_events o JOIN episodes e USING (episode)
WHERE o.episode = 2 AND o.seconds BETWEEN 2235 AND 2255
ORDER BY o.seconds;`;

// 8. The floor layer: who had the word. Per panelist, over the slots the moderator gave (floor_slots) and the overlaps placed
//    in them (floor_events). received = someone talked over him while it was his turn (took = and he lost the word);
//    made = he talked over someone else's turn; recovered = he took his own word back. Rates: received per 10 min of his own
//    floor speech, made per 10 min of the OTHER panelists' floor speech (the time he could have talked over them).
export const floorSql = f => `
WITH slots AS (SELECT owner AS name, SUM(owner_speech_s) / 60 AS minutes FROM floor_slots WHERE ${epWhere(f)} GROUP BY 1),
     total AS (SELECT COALESCE(SUM(minutes), 0) AS m FROM slots),
     ev AS (SELECT owner, starter, class FROM floor_events WHERE ${epWhere(f)})
SELECT p.key, p.name, p.short,
       ROUND(COALESCE(s.minutes, 0), 1)                                                         AS floor_min,
       ROUND((SELECT m FROM total) - COALESCE(s.minutes, 0), 1)                                 AS others_min,
       (SELECT COUNT(*) FROM ev WHERE owner = p.name AND class LIKE 'intrusion%')::INTEGER      AS received,
       (SELECT COUNT(*) FROM ev WHERE owner = p.name AND class = 'intrusion_takeover')::INTEGER AS took,
       (SELECT COUNT(*) FROM ev WHERE starter = p.name AND class LIKE 'intrusion%')::INTEGER    AS made,
       (SELECT COUNT(*) FROM ev WHERE owner = p.name AND class = 'recovery')::INTEGER           AS recovered,
       ROUND((SELECT COUNT(*) FROM ev WHERE owner = p.name AND class LIKE 'intrusion%') / NULLIF(s.minutes, 0) * 10, 1)                       AS received_per_10min,
       ROUND((SELECT COUNT(*) FROM ev WHERE starter = p.name AND class LIKE 'intrusion%') / NULLIF((SELECT m FROM total) - s.minutes, 0) * 10, 1) AS made_per_10min
FROM people p LEFT JOIN slots s ON s.name = p.name
WHERE NOT p.moderator
ORDER BY p.ord;`;

// 8b. What happens to the 3 in 4 overlaps that are not between panelists: the share of each kind, for the explanation.
export const floorKindsSql = f => `
SELECT CASE WHEN class LIKE 'intrusion%' THEN 'intrusion' ELSE class END AS kind, COUNT(*)::INTEGER AS n
FROM floor_events WHERE ${epWhere(f)} GROUP BY 1 ORDER BY n DESC;`;

// 9. The floor layer episode by episode, for the quadrant: per person and episode, minutes of own turn and of the others' turns,
//    cuts received in own turn and cuts made to others.
export const floorEvolutionSql = () => `
WITH s AS (SELECT episode, owner AS name, SUM(owner_speech_s) / 60 AS minutes FROM floor_slots GROUP BY 1, 2),
     t AS (SELECT episode, SUM(minutes) AS m FROM s GROUP BY 1),
     r AS (SELECT episode, owner AS name, COUNT(*) AS n FROM floor_events WHERE class LIKE 'intrusion%' GROUP BY 1, 2),
     m AS (SELECT episode, starter AS name, COUNT(*) AS n FROM floor_events WHERE class LIKE 'intrusion%' GROUP BY 1, 2)
SELECT s.episode, p.key, p.name, s.minutes AS own_min, t.m - s.minutes AS others_min,
       COALESCE(r.n, 0)::INTEGER AS received, COALESCE(m.n, 0)::INTEGER AS made
FROM s JOIN t USING (episode) JOIN people p ON p.name = s.name
LEFT JOIN r ON r.episode = s.episode AND r.name = s.name
LEFT JOIN m ON m.episode = s.episode AND m.name = s.name
ORDER BY s.episode, p.ord;`;

// 10. The moderator view: overlaps in which she takes part, per panelist, by what happened (column `sub` of floor_events).
//     Rates per 10 minutes of the panelist's own turn.
export const moderatorSql = f => `
WITH slots AS (SELECT owner AS name, SUM(owner_speech_s) / 60 AS minutes FROM floor_slots WHERE ${epWhere(f)} GROUP BY 1),
     ev AS (SELECT panelist, sub FROM floor_events WHERE class = 'moderator' AND panelist <> '' AND ${epWhere(f)})
SELECT p.key, p.name, p.short, ROUND(COALESCE(s.minutes, 0), 1) AS floor_min,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub IN ('ends_answer', 'owner_pauses', 'owner_continues'))::INTEGER AS cut_in,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'ends_answer')::INTEGER     AS ends,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'owner_pauses')::INTEGER    AS paused,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'owner_continues')::INTEGER AS continued,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'handoff')::INTEGER         AS handoff,
       (SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'panelist_over_her')::INTEGER AS over,
       ROUND((SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub IN ('ends_answer', 'owner_pauses', 'owner_continues')) / NULLIF(s.minutes, 0) * 10, 1) AS cut_in_per_10min,
       ROUND((SELECT COUNT(*) FROM ev WHERE panelist = p.name AND sub = 'panelist_over_her') / NULLIF(s.minutes, 0) * 10, 1) AS over_per_10min
FROM people p LEFT JOIN slots s ON s.name = p.name
WHERE NOT p.moderator
ORDER BY p.ord;`;

// 11. Types of cut per panelist: how the cuts in his own turn ended (rec_*), how the cuts he made ended for the person he cut
//     (made_*), and what he did in his own turn (recovery, over_other). Counts.
export const floorTypesSql = f => {
  const n = (who, cls) => `(SELECT COUNT(*) FROM ev WHERE ${who} = p.name AND class = '${cls}')::INTEGER`;
  const outcomes = ['takeover', 'resisted', 'contested', 'cut'];
  return `
WITH ev AS (SELECT owner, starter, class FROM floor_events WHERE ${epWhere(f)})
SELECT p.key, p.name, p.short,
       ${outcomes.map(o => `${n('owner', 'intrusion_' + o)} AS rec_${o}`).join(',\n       ')},
       ${outcomes.map(o => `${n('starter', 'intrusion_' + o)} AS made_${o}`).join(',\n       ')},
       ${n('owner', 'recovery')} AS recovery,
       ${n('owner', 'owner_over_other')} AS over_other
FROM people p WHERE NOT p.moderator ORDER BY p.ord;`;
};

// 12. The zones: every turn the moderator gave (floor_slots) and every overlap (floor_events), for the timeline.
export const zonesSlotsSql = () => `
SELECT episode, topic, owner, start_s, floor_end_s, end_s FROM floor_slots ORDER BY episode, start_s;`;
export const zonesEventsSql = () => `
SELECT f.episode, f.seconds, f.time, f.topic, f.owner, f.starter, f.overlapped, f.overlap_s, f.class, f.sub, f.detail, e.audio_file
FROM floor_events f JOIN episodes e USING (episode) ORDER BY f.episode, f.seconds;`;

// 13. The moments behind one segment of the types chart, to list and hear. row: 'rec' (cut in his own turn), 'made' (he cut someone's
//     turn), 'own' (what he did in his own turn); kind: the class of floor_events.
export const floorTypeEventsSql = (f, name, row, kind) => `
SELECT o.episode, o.seconds, o.time, o.starter, o.overlapped, o.overlap_s, o.detail, e.audio_file
FROM floor_events o JOIN episodes e USING (episode)
WHERE ${epWhere(f, 'o.episode')} AND o.class = ${sqlString(kind)} AND ${row === 'made' ? 'o.starter' : 'o.owner'} = ${sqlString(name)}
ORDER BY o.episode, o.seconds
LIMIT 100;`;
