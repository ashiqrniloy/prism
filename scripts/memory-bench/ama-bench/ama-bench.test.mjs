import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AMA_JUDGE_PROMPT,
  amaAccuracyRows,
  amaJudgePrompt,
  amaProjectId,
  assertAmaReportHasNoText,
  chunkTrajectory,
  episodeCheckpoint,
  extractAnswer,
  judgeScore,
  parseAmaArgs,
  parseJudgeVerdict,
  partitionEpisodeIds,
  runAmaOffline,
} from "./run.mjs";

/** A synthetic two-episode mini dataset (never the real one): each answer is a token that appears in the trajectory. */
function miniDataset() {
  const episode = (id, domain, facts) => ({
    episode_id: id,
    task: `Synthetic task number ${id}: find the hidden marker values in the rooms`,
    task_type: "synthetic",
    domain,
    success: true,
    num_turns: facts.length,
    total_tokens: 400,
    trajectory: facts.map(([room, value], index) => ({
      turn_idx: index,
      action: `open the cabinet inside room ${room} carefully`,
      observation: `The cabinet inside room ${room} holds marker ${value} beside a lamp.`,
    })),
    qa_pairs: facts.map(([room, value], index) => ({
      question: `Which marker value did the agent find inside room ${room}?`,
      answer: value,
      question_uuid: `${id}-q${index}`,
      type: ["A", "B", "C", "D"][index % 4],
    })),
  });
  return [
    episode(9001, "SYNTH-ONE", [
      ["alpha", "zebra42"],
      ["beta", "orchid17"],
    ]),
    episode(9002, "SYNTH-TWO", [
      ["gamma", "falcon88"],
      ["delta", "pebble05"],
      ["epsilon", "quartz63"],
    ]),
  ];
}

const withTemp = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), "prism-ama-bench-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("AMA-Bench job runner (plan 219 Task 7)", () => {
  test(
    "ama_bench_offline_job_scores_and_pairs_items",
    async () => {
      await withTemp(async (dir) => {
        const episodes = miniDataset();
        const reports = {};
        for (const arm of ["P", "full-r", "session"])
          reports[arm] = await runAmaOffline({
            episodes,
            arm,
            jobId: `test-${arm}`,
            storeRoot: join(dir, "stores"),
            checkpointRoot: join(dir, "checkpoints"),
            concurrency: 2,
          });
        for (const [arm, report] of Object.entries(reports)) {
          expect(report.kind).toBe("219-ama-bench-job");
          expect(report.status).toBe("completed");
          expect(report.arm).toBe(arm);
          expect(report.episodes.map((episode) => episode.episode_id)).toEqual(["9001", "9002"]);
          expect(report.summary.questions).toBe(5);
          for (const episode of report.episodes) {
            expect(episode.ingest.chunks).toBeGreaterThanOrEqual(1);
            expect(episode.ingest.steps).toBe(episode.questions.length);
            for (const q of episode.questions) {
              expect(q.judges).toHaveLength(2);
              expect([0, 0.5, 1]).toContain(q.score);
              for (const judge of q.judges) expect(["yes", "no"]).toContain(judge.verdict);
            }
          }
          const scores = report.episodes.flatMap((episode) => episode.questions.map((q) => q.score));
          expect(report.summary.accuracy).toBeCloseTo(scores.reduce((n, s) => n + s, 0) / scores.length, 6);
          // The two offline judges apply one rule; the second hides the opposite word in <think>, so they agree.
          expect(report.summary.judgeAgreement).toBe(1);
          expect(Object.keys(report.summary.byType).sort()).toEqual(["A", "B", "C", "D"]);
          expect(Object.keys(report.summary.byDomain).sort()).toEqual(["SYNTH-ONE", "SYNTH-TWO"]);
        }
        // P captures exchanges, so recall returns the replayed steps and the scripted answer carries the marker.
        expect(reports.P.summary.accuracy).toBe(1);
        expect(reports["full-r"].episodes[0].rehearsal.passes).toBeGreaterThanOrEqual(1);
        // The project scope is live (a malformed project id would disable it and Rehearsal's writes would be refused).
        expect(reports["full-r"].episodes[0].rehearsal.writes).toBeGreaterThanOrEqual(1);
        expect(reports["full-r"].episodes[0].rehearsal.rejectedByReason.scope ?? 0).toBe(0);
        expect(amaProjectId(9001)).toMatch(/^[a-z0-9-]{1,40}--[0-9a-f]{8}$/);
        expect(reports.P.episodes[0].rehearsal).toBeNull();
        expect(reports.P.episodes[0].store.sqliteSha256).toMatch(/^[0-9a-f]{64}$/);
        // Pairing: every arm yields the identical item set (ids, clusters, abilities).
        const keys = (report) =>
          amaAccuracyRows(report)
            .map((row) => `${row.cluster}/${row.id}/${row.ability}`)
            .sort();
        expect(keys(reports["full-r"])).toEqual(keys(reports.P));
        expect(keys(reports.session)).toEqual(keys(reports.P));
        expect(amaAccuracyRows(reports.P)[0]).toEqual({ id: "9001-q0", cluster: "9001", ability: "A", score: 1 });
        // A re-run on the same protocol resumes from the episode checkpoints (identical rows).
        const again = await runAmaOffline({
          episodes,
          arm: "P",
          jobId: "test-P",
          storeRoot: join(dir, "stores"),
          checkpointRoot: join(dir, "checkpoints"),
        });
        expect(again.episodes).toEqual(reports.P.episodes);
        expect(again.usage.byRoute.answer.exchanges).toBe(0);
        const checkpoint = episodeCheckpoint({ job: "test-P", protocol: reports.P.protocol, root: join(dir, "checkpoints") });
        expect(JSON.parse(await readFile(join(checkpoint.dir, "9001.json"), "utf8")).episode_id).toBe("9001");
      });
    },
    { timeout: 300_000 },
  );

  test("ama_bench_refuses_heldout_partitions_live", () => {
    const live = [
      "--job",
      "j",
      "--arm",
      "full-r",
      "--model",
      "opencode-go/hy4-flash-free",
      "--worker",
      "opencode-go/muse-spark-1.3-contributor",
      "--judges",
      "opencode-go/muse-spark-1.3-contributor,opencode-go/deepseek-v4.1-flash",
      "--max-input-tokens",
      "1000",
      "--output",
      "/tmp/x.json",
    ];
    expect(parseAmaArgs([...live, "--partition", "dev"]).partition).toBe("dev");
    for (const partition of ["heldout-a", "heldout-b"]) {
      expect(() => parseAmaArgs([...live, "--partition", partition])).toThrow(/AmaBenchHeldOut/);
      expect(() => parseAmaArgs(["--offline", "--job", "j", "--arm", "P", "--output", "/tmp/x", "--partition", partition])).toThrow(
        /AmaBenchHeldOut/,
      );
    }
    expect(() => parseAmaArgs([...live, "--partition", "test"])).toThrow(/unknown partition/);
    const draw = { abilities: { dev: { X: ["1"] }, "heldout-a": { X: ["2"] }, "heldout-b": { X: ["3"] } } };
    expect(partitionEpisodeIds(draw, "dev")).toEqual(["1"]);
    expect(() => partitionEpisodeIds(draw, "heldout-a")).toThrow(/AmaBenchHeldOut/);
    expect(() => partitionEpisodeIds(draw, "dev", ["2"])).toThrow(/not in partition dev/);
  });

  test(
    "ama_bench_report_carries_no_text",
    async () => {
      await withTemp(async (dir) => {
        const episodes = miniDataset();
        const report = await runAmaOffline({ episodes, arm: "full-r", jobId: "text", storeRoot: join(dir, "stores") });
        const json = JSON.stringify(report);
        for (const episode of episodes) {
          expect(json).not.toContain(episode.task);
          for (const step of episode.trajectory) {
            expect(json).not.toContain(step.action);
            expect(json).not.toContain(step.observation);
          }
          for (const qa of episode.qa_pairs) {
            expect(json).not.toContain(qa.question);
            expect(json).not.toContain(`"${qa.answer}"`);
          }
        }
        expect(assertAmaReportHasNoText(report, episodes)).toBe(true);
        const leaked = { ...report, note: episodes[0].trajectory[0].observation };
        expect(() => assertAmaReportHasNoText(leaked, episodes)).toThrow(/dataset text/);
      });
    },
    { timeout: 300_000 },
  );

  test("ama_bench_judge_prompt_matches_upstream_shape", () => {
    // Upstream's fixed lines, in order (AMA-Hub utils/evaluation_metrics.py:153-169).
    const lines = [
      "You are an expert evaluator. You will be given a question, a reference answer, and a predicted answer.",
      "Your task is to determine if the predicted answer is correct based on:",
      "1. Factual correctness compared to the reference",
      "2. Completeness of the answer",
      "3. Relevance to the question",
      "",
      "{context_str}",
      "",
      "Question: {question}",
      "",
      "Reference Answer: {golden_answer}",
      "",
      "Predicted Answer: {predicted_answer}",
      "",
      'Is the predicted answer correct? Respond with ONLY "yes" or "no". Do not include any thinking process, explanation, or additional text.',
      "",
      "Answer:<think></think>",
    ];
    expect(AMA_JUDGE_PROMPT).toBe(lines.join("\n"));
    const prompt = amaJudgePrompt({ question: "Q?", answer: "R", predicted: "P", taskType: "web", episodeId: "7", task: "T" });
    expect(prompt).toContain(
      "\n\nTask Type: web\nEpisode ID: 7\nTask Context: T\n\nQuestion: Q?\n\nReference Answer: R\n\nPredicted Answer: P\n\n",
    );
    expect(prompt.endsWith("Answer:<think></think>")).toBe(true);
    // Empty context fields leave an empty line, as Python's "\n".join([]) does.
    expect(amaJudgePrompt({ question: "Q", answer: "R", predicted: "P" })).toContain("3. Relevance to the question\n\n\n\nQuestion: Q");
    // Upstream's parse: <think> removed, last whole-word yes/no wins, neither falls back to F1.
    expect(parseJudgeVerdict("yes")).toBe("yes");
    expect(parseJudgeVerdict("No.")).toBe("no");
    expect(parseJudgeVerdict("<think>yes it is</think>\nno")).toBe("no");
    expect(parseJudgeVerdict("At first no, but on reflection: Yes")).toBe("yes");
    expect(parseJudgeVerdict("yesterday nobody")).toBeNull();
    expect(judgeScore("maybe", { predicted: "drawer three", answer: "drawer three" })).toEqual({ verdict: "unparsed", score: 1 });
    expect(judgeScore("<THINK>no</THINK> yes", { predicted: "x", answer: "y" })).toEqual({ verdict: "yes", score: 1 });
    expect(extractAnswer("reasoning...\nAnswer[1]: the red key")).toBe("the red key");
    expect(extractAnswer("plain reply")).toBe("plain reply");
    // Chunking: the task once in front, steps formatted as specified, each chunk within ~3,000 tokens.
    const long = {
      task: "T",
      trajectory: Array.from({ length: 40 }, (_, i) => ({ turn_idx: i, action: "a".repeat(800), observation: "o".repeat(800) })),
    };
    const { steps, chunks } = chunkTrajectory(long);
    expect(steps).toBe(40);
    expect(chunks[0].startsWith("Task: T\nTrajectory step 0: ACTION: a")).toBe(true);
    expect(chunks.join("\n").match(/Trajectory step \d+: ACTION: a+ OBSERVATION: o+/g)).toHaveLength(40);
    for (const chunk of chunks) expect(Math.ceil(chunk.length / 4)).toBeLessThanOrEqual(3_000);
    expect(chunks.filter((chunk) => chunk.includes("Task: T"))).toHaveLength(1);
  });
});
