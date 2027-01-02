import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { baseModelTable } from "../src/core/models.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { ProviderError, type ModelTask } from "../src/providers/types.ts";
import { advance, writeAnswers, type Step } from "../src/run/pipeline.ts";
import { readUsage, runToCompletion, summarizeUsage } from "../src/run/runner.ts";
import { RunStore } from "../src/run/store.ts";
import { cli, OPTS, taskFromFile, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [], maxAttempts: 2 };
const IDEA = "Build a to-do web app with sign-in and per-user lists. Users must never see each other's lists.";

/** The mock's answer for a task, with the question writer asking these questions instead of its own. */
function answerAsking(task: ModelTask, questions: string[]): string {
  return task.id === "enhance-initial-question_writer" ? JSON.stringify({ questions }) : mockAnswer(task);
}

test("API mode: the whole pipeline runs to a prompt, every call is in usage.jsonl", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient();
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.equal(store.meta().status, "done");
    const prompt = store.readText("prompt.md") ?? "";
    assert.match(prompt, /## How to work/);
    assert.match(prompt, /Never deploy/);
    const usage = readUsage(store);
    assert.equal(usage.length, client.calls.length);
    const phases = summarizeUsage(usage).byPhase.map((p) => p.phase);
    assert.deepEqual(phases, ["enhancement", "review", "final step"]);
    // Questions were not asked, so they are carried into the brief as unconfirmed.
    const synthTask = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    assert.match(synthTask.user, /Unanswered question: Who are the users\?/);
    // The runs folder keeps itself out of git.
    assert.equal(fs.readFileSync(path.join(t.dir, "runs", ".gitignore"), "utf8").trim().split("\n").pop(), "*");
  } finally {
    t.cleanup();
  }
});

test("a key-level error stops the run at once and the run resumes later", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    let calls = 0;
    const failing = {
      provider: "mock",
      async complete(): Promise<never> {
        calls++;
        throw new ProviderError("auth", "The API rejected the key.");
      },
    };
    await assert.rejects(runToCompletion(store, ctx, { client: failing, models, concurrency: 3 }), /rejected the key/);
    assert.ok(calls <= 3, `stopped after ${calls} calls`);
    assert.equal(store.meta().status, "failed");
    const step = await runToCompletion(store, ctx, { client: new MockClient(), models, concurrency: 3 });
    assert.equal(step.kind, "done");
  } finally {
    t.cleanup();
  }
});

test("an invalid answer is retried once, then the reviewer becomes a placeholder", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    let verdictTries = 0;
    const client = new MockClient((task) => {
      if (task.role === "verdict" && verdictTries++ === 0) return { text: "not json at all" };
      if (task.id === "reviewer-qa") return { text: "", stopReason: "refusal" };
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 2 });
    assert.equal(step.kind, "done");
    assert.equal(verdictTries, 2);
    assert.ok(store.exists("outputs/rejected/verdict.1.txt"));
    const qa = store.readJson<{ value: Record<string, unknown> }>("review/reviewers/qa.json");
    assert.equal(qa?.value._refused, true);
  } finally {
    t.cleanup();
  }
});

test("asked questions wait for answers; answered ones reach the second pass", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient();
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    assert.equal(store.meta().status, "needs_answers");
    writeAnswers(store, [{ question: "Who are the users?", answer: "Just me and my partner." }], false);
    const done = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(done.kind, "done");
    const further = client.calls.find((c) => c.id === "enhance-further-orchestrator");
    assert.ok(further && further.user.includes("Just me and my partner."));
    // Specialists ran once: the second pass reuses their analyses. The one new call reads the answers.
    const specialists = client.calls.filter((c) => c.role === "enhance_specialist").map((c) => c.id);
    assert.equal(specialists.filter((id) => id.startsWith("enhance-initial-")).length, 3);
    assert.deepEqual(specialists.filter((id) => !id.startsWith("enhance-initial-")), ["enhance-answers-prompt_security"]);
    // The safety screen read the answers before the second pass did, and its call is recorded like every other.
    const order = client.calls.map((c) => c.id);
    assert.ok(order.indexOf("enhance-answers-prompt_security") < order.indexOf("enhance-further-orchestrator"), order.join(", "));
    const usage = readUsage(store);
    assert.equal(usage.length, client.calls.length);
    assert.deepEqual(usage.filter((u) => u.task === "enhance-answers-prompt_security").map((u) => `${u.role}, ${u.phase}`), ["enhance_specialist, enhancement"]);
  } finally {
    t.cleanup();
  }
});

test("the refine step keeps eight of nine questions", async () => {
  const t = tempHome();
  try {
    const nine = Array.from({ length: 9 }, (_, i) => `Question ${i + 1}?`);
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient((task) => ({ text: answerAsking(task, nine) }));
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    assert.deepEqual((waiting as Extract<Step, { kind: "questions" }>).questions, nine.slice(0, 8));
  } finally {
    t.cleanup();
  }
});

test("a question holding a line break and an escape character is stored and returned as one line", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient((task) => ({ text: answerAsking(task, ["Which users\nsign in,\r\n\tand \u001b[31mhow?", `Too long ${"x".repeat(700)}`]) }));
    const asked: string[] = [];
    // The terminal records each answer under the question's text as it was asked.
    const ask = async (questions: string[]) => {
      asked.push(...questions);
      return questions.map((question, i) => ({ question, answer: `Answer ${i + 1}.` }));
    };
    const done = await runToCompletion(store, ctx, { client, models, concurrency: 3, ask });
    assert.equal(done.kind, "done");
    assert.equal(asked[0], "Which users sign in, and [31mhow?");
    assert.equal(asked.length, 2);
    assert.equal(asked[1]?.length, 600, "a long question is cut to the limit");
    const stored = store.readJson<{ value: string[] }>("enhance/initial/question_writer.json");
    assert.deepEqual(stored?.value, asked);
    // Each answer is matched to its question by the question's text, so a question that was flattened or cut must still count as answered.
    const further = client.calls.find((c) => c.id === "enhance-further-orchestrator") as ModelTask;
    assert.ok(further.user.includes(JSON.stringify({ question: "Which users sign in, and [31mhow?", answer: "Answer 1." })), further.user);
    const synth = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    assert.ok(!synth.user.includes("Unanswered question"), synth.user);
  } finally {
    t.cleanup();
  }
});

test("an answer an older build recorded under the question as the model wrote it still counts as answered", async () => {
  const t = tempHome();
  try {
    // Two spaces in a row, a line break and a no-break space: the asked list flattens all three now.
    const written = ["Who signs in?  Staff or customers?", "Qui sont\nles utilisateurs\u202f?"];
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient((task) => ({ text: answerAsking(task, [...written, "Which plan?"]) }));
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.deepEqual((waiting as Extract<Step, { kind: "questions" }>).questions, ["Who signs in? Staff or customers?", "Qui sont les utilisateurs ?", "Which plan?"]);
    // The older build kept the question's text as it came, and the run format did not change, so its folder is read.
    writeAnswers(store, written.map((question, i) => ({ question, answer: `Answer ${i + 1}.` })), false);
    const done = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(done.kind, "done", JSON.stringify(done));
    const synth = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    assert.ok(synth.user.includes("Answer 1.") && synth.user.includes("Answer 2."), synth.user);
    // Only the question nobody answered is carried as unconfirmed.
    assert.deepEqual(synth.user.match(/Unanswered question: .*/g), ["Unanswered question: Which plan?"], synth.user);
  } finally {
    t.cleanup();
  }
});

test("the answer command takes eight answers", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const nine = Array.from({ length: 9 }, (_, i) => `Question ${i + 1}?`);
    // One question comes with a line break: the answer command reads the questions back from the run folder, and must match them the same way.
    nine[1] = "Question 2,\nin two lines?";
    const answerTasks = (step: Record<string, unknown>) => {
      for (const task of step.tasks as Array<{ task_file: string; answer_file: string }>) {
        fs.writeFileSync(task.answer_file, answerAsking(taskFromFile(fs.readFileSync(task.task_file, "utf8")), nine));
      }
    };
    const start = cli("bin-skill", ["start", IDEA], { cwd: t.dir, env });
    assert.equal(start.status, 0, start.stderr);
    const run = String(start.json().run);
    let step = start.json();
    for (let i = 0; i < 5 && step.status === "tasks"; i++) {
      answerTasks(step);
      step = cli("bin-skill", ["next", run], { cwd: t.dir, env }).json();
    }
    assert.equal(step.status, "questions", JSON.stringify(step));
    const questions = step.questions as string[];
    assert.equal(questions.length, 8);
    assert.equal(questions[1], "Question 2, in two lines?");

    // A run folder from an older build holds the question as the model wrote it. Its answer is still recorded under the text that was asked.
    const storedFile = path.join(run, "enhance/initial/question_writer.json");
    const stored = JSON.parse(fs.readFileSync(storedFile, "utf8")) as { value: string[] };
    stored.value[1] = nine[1] as string;
    fs.writeFileSync(storedFile, JSON.stringify(stored));

    fs.writeFileSync(String(step.answers_file), JSON.stringify(questions.map((_, i) => `Answer ${i + 1}.`)));
    const answered = cli("bin-skill", ["answer", run, "--file", String(step.answers_file)], { cwd: t.dir, env });
    assert.equal(answered.status, 0, answered.stderr);
    const recorded = JSON.parse(fs.readFileSync(path.join(run, "enhance/answers.json"), "utf8")) as { answers: Array<{ question: string; answer: string }> };
    assert.deepEqual(recorded.answers, questions.map((question, i) => ({ question, answer: `Answer ${i + 1}.` })));

    step = answered.json();
    for (let i = 0; i < 10 && step.status === "tasks"; i++) {
      answerTasks(step);
      step = cli("bin-skill", ["next", run], { cwd: t.dir, env }).json();
    }
    assert.equal(step.status, "done", JSON.stringify(step));
    const further = fs.readFileSync(path.join(run, "tasks/enhance-further-orchestrator.md"), "utf8");
    for (let i = 0; i < 8; i++) assert.ok(further.includes(`"answer":"Answer ${i + 1}."`), `answer ${i + 1} reached the second pass`);
    assert.ok(!fs.readFileSync(path.join(run, "tasks/synthesis.md"), "utf8").includes("Unanswered question"), "every answered question counts as answered");
  } finally {
    t.cleanup();
  }
});

test("harness mode: task files in, answer files out, a bad answer is sent back with the reason", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: { ...OPTS, ask: false }, toolVersion: "test" });
    const hctx = { customAgents: [], maxAttempts: 3 };
    let step: Step = advance(store, hctx);
    let rounds = 0;
    let sentBack = false;
    while (step.kind === "tasks" && rounds++ < 20) {
      for (const p of step.tasks) {
        const file = fs.readFileSync(p.promptFile, "utf8");
        assert.match(file, /This is a writing task/);
        assert.ok(file.includes(p.outputFile));
        if (p.task.role === "verdict" && !sentBack) {
          fs.writeFileSync(p.outputFile, "I think it is fine.");
          sentBack = true;
        } else {
          if (p.task.role === "verdict") assert.match(file, /Your previous answer was rejected/);
          fs.writeFileSync(p.outputFile, mockAnswer(p.task));
        }
      }
      step = advance(store, hctx);
    }
    assert.equal(step.kind, "done");
    assert.ok(sentBack);
    assert.equal(readUsage(store).length, 0, "harness mode records no API usage");
  } finally {
    t.cleanup();
  }
});

test("the skill script drives a run with JSON steps and never needs a key", () => {
  const t = tempHome();
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills/aidea/scripts/aidea.mjs");
  if (!fs.existsSync(script)) return; // built by `npm run build`; `npm run check` builds first
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd: t.dir, env, encoding: "utf8" }));
    const first = run("start", "--no-ask");
    assert.equal(first.status, "needs_idea");
    fs.writeFileSync(first.idea_file, IDEA);
    let step = run("next", first.run);
    let rounds = 0;
    while (step.status === "tasks" && rounds++ < 20) {
      for (const task of step.tasks) {
        const md = fs.readFileSync(task.task_file, "utf8");
        const role = /# aidea task: (\S+)/.exec(md)?.[1] ?? "";
        fs.writeFileSync(task.answer_file, mockAnswer(taskFromFile(md)));
        assert.equal(task.attempt, 1, `${task.id} was asked once: the built script accepted every answer`);
      }
      step = run("next", step.run);
    }
    assert.equal(step.status, "done");
    assert.ok(fs.readFileSync(step.prompt_file, "utf8").includes("## Goal"));
    // The built script took the question writer's answer: its question was not asked (--no-ask), so the brief's writer reads it as unanswered.
    assert.deepEqual(step.warnings.filter((w: string) => /question writer/.test(w)), []);
    assert.ok(fs.readFileSync(path.join(step.run, "tasks/synthesis.md"), "utf8").includes("Unanswered question: Who are the users?"));
  } finally {
    t.cleanup();
  }
});
