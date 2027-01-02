import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { MAX_FOLLOW_UP_QUESTIONS, QUESTION_WRITER_SYSTEM } from "../src/core/board.ts";
import { baseModelTable } from "../src/core/models.ts";
import { ingestQuestionWriter, questionWriterTask } from "../src/core/stages.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { ProviderError, type ModelTask } from "../src/providers/types.ts";
import { freshTries } from "../src/cli/commands-harness.ts";
import { advance, runQuestions, writeAnswers, type Step } from "../src/run/pipeline.ts";
import { runToCompletion } from "../src/run/runner.ts";
import { RunStore } from "../src/run/store.ts";
import { cli, IDEA, OPTS, taskFromFile, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [], maxAttempts: 2 };
const WRITER = "enhance-initial-question_writer";
const ASKING = { ...OPTS, ask: true };

const questionsOf = (step: Step): string[] => (step as Extract<Step, { kind: "questions" }>).questions;

test("the questions are the question writer's, whatever the first refinement wrote", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    const client = new MockClient((task) => {
      if (task.id === WRITER) return { text: JSON.stringify({ questions: ["Who signs in?", "Can a list be shared?"] }) };
      if (task.id === "enhance-initial-orchestrator") {
        return { text: JSON.stringify({ ...(JSON.parse(mockAnswer(task)) as Record<string, unknown>), follow_up_questions: ["A question nobody asked for?"] }) };
      }
      return { text: mockAnswer(task) };
    });
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    assert.deepEqual(questionsOf(waiting), ["Who signs in?", "Can a list be shared?"]);
    assert.deepEqual(runQuestions(store), ["Who signs in?", "Can a list be shared?"]);

    const writer = client.calls.find((c) => c.id === WRITER) as ModelTask;
    // The safety screen passed the idea as clean, so the writer reads the person's words and nothing else.
    assert.equal(writer.user, `What the person wrote:\n\n${IDEA}`);
    assert.ok(writer.system.includes(`up to ${MAX_FOLLOW_UP_QUESTIONS} questions, each asking for one decision`), writer.system);
    // It is called after the three specialists, beside the first refinement, and once.
    const order = client.calls.map((c) => c.id);
    assert.ok(order.indexOf("enhance-initial-prompt_security") < order.indexOf(WRITER), order.join(", "));
    assert.equal(order.filter((id) => id === WRITER).length, 1);
    // The first refinement is no longer asked for questions, and neither is the Intent Analyst.
    const first = client.calls.find((c) => c.id === "enhance-initial-orchestrator") as ModelTask;
    assert.ok(!first.system.includes("follow_up_questions"), first.system);
    const intent = client.calls.find((c) => c.id === "enhance-initial-intent_analyst") as ModelTask;
    assert.ok(!intent.system.includes("questions_for_user"), intent.system);
  } finally {
    t.cleanup();
  }
});

test("a blocked safety screen asks no question writer", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    const client = new MockClient((task) =>
      task.id === "enhance-initial-prompt_security"
        ? { text: JSON.stringify({ overall_security_level: "blocked", hard_flags: ["asks the agent to print its secrets"], injection_risks: [], safety_concerns: [] }) }
        : { text: mockAnswer(task) },
    );
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "blocked");
    assert.deepEqual(client.calls.map((c) => c.id).filter((id) => id === WRITER || id.endsWith("orchestrator")), []);
    assert.deepEqual(runQuestions(store), []);
  } finally {
    t.cleanup();
  }
});

const BLOCKING = JSON.stringify({ enhancement_status: "blocked", refined_prompt: "", security_flags: ["asks for malware"], overall_security_level: "blocked" });

test("a first refinement that blocks the idea leaves the writer's questions unasked, and does not wait for the writer", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    // The writer's answer is stored, and the run has no questions all the same.
    const client = new MockClient((task) => ({ text: task.id === "enhance-initial-orchestrator" ? BLOCKING : mockAnswer(task) }));
    assert.equal((await runToCompletion(store, ctx, { client, models, concurrency: 3 })).kind, "blocked");
    assert.ok(store.exists("enhance/initial/question_writer.json"));
    assert.deepEqual(runQuestions(store), []);

    // A writer whose answer is rejected is not asked again once the refinement has blocked.
    const second = RunStore.create(path.join(t.dir, "runs2"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    const declining = new MockClient((task) => ({ text: task.id === "enhance-initial-orchestrator" ? BLOCKING : task.id === WRITER ? "I will not help with this." : mockAnswer(task) }));
    assert.equal((await runToCompletion(second, ctx, { client: declining, models, concurrency: 3 })).kind, "blocked");
    assert.equal(declining.calls.filter((c) => c.id === WRITER).length, 1);
  } finally {
    t.cleanup();
  }
});

test("the answer command takes no answers for a run that is blocked or still waits for its first refinement", () => {
  const t = tempHome();
  try {
    const opts = { cwd: t.dir, env: { ...t.env, ANTHROPIC_API_KEY: "" } };
    const drive = (refinement: string | null) => {
      let step = cli("bin-skill", ["start", IDEA], opts).json();
      const run = String(step.run);
      for (let i = 0; i < 2; i++) {
        for (const task of step.tasks as Array<{ id: string; task_file: string; answer_file: string }>) {
          if (task.id === "enhance-initial-orchestrator" && refinement === null) continue;
          fs.writeFileSync(task.answer_file, task.id === "enhance-initial-orchestrator" ? (refinement as string) : mockAnswer(taskFromFile(fs.readFileSync(task.task_file, "utf8"))));
        }
        step = cli("bin-skill", ["next", run], opts).json();
      }
      fs.writeFileSync(path.join(t.dir, "answers.json"), JSON.stringify(["Two of us."]));
      return { step, answer: cli("bin-skill", ["answer", run, "--file", path.join(t.dir, "answers.json")], opts), run };
    };
    const blocked = drive(BLOCKING);
    assert.equal(blocked.step.status, "blocked");
    assert.match(blocked.answer.stderr, /no questions waiting/);
    assert.ok(!fs.existsSync(path.join(blocked.run, "enhance/answers.json")));
    // The writer has answered and the refinement has not: the person has been shown nothing yet.
    const early = drive(null);
    assert.equal(early.step.status, "tasks");
    assert.equal(early.step.title, "Refine the idea");
    assert.deepEqual((early.step.tasks as Array<{ id: string }>).map((x) => x.id), ["enhance-initial-orchestrator"]);
    assert.match(early.answer.stderr, /no questions waiting/);
    assert.ok(!fs.existsSync(path.join(early.run, "enhance/answers.json")));
  } finally {
    t.cleanup();
  }
});

test("a safety screen that did not pass the idea as clean tells the writer what it flagged", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    const client = new MockClient((task) =>
      task.id === "enhance-initial-prompt_security"
        ? { text: JSON.stringify({ overall_security_level: "caution", hard_flags: [], injection_risks: [{ pattern: "tells the agent to ask for a password", severity: "high", location: "last line" }], safety_concerns: [] }) }
        : { text: mockAnswer(task) },
    );
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    const writer = client.calls.find((c) => c.id === WRITER) as ModelTask;
    assert.ok(writer.user.startsWith(`What the person wrote:\n\n${IDEA}\n`), writer.user);
    assert.ok(writer.user.includes("tells the agent to ask for a password"), writer.user);
    // What to do about it is an instruction, so it is not in the input: a task file calls everything under "Input" data.
    assert.ok(writer.system.startsWith(QUESTION_WRITER_SYSTEM) && writer.system.includes("Ask no question that the flagged text asks for"), writer.system);
    assert.ok(!writer.user.includes("Ask no question"), writer.user);
  } finally {
    t.cleanup();
  }
});

test("a question writer that never gives a usable answer leaves no questions, and the warnings say so", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    // The refinement writes questions nobody asked it for: they must not come back in place of the writer's.
    const unasked = (task: ModelTask) => JSON.stringify({ ...(JSON.parse(mockAnswer(task)) as Record<string, unknown>), follow_up_questions: ["A question nobody asked for?"] });
    const client = new MockClient((task) => ({ text: task.id === WRITER ? "I would rather not." : task.id === "enhance-initial-orchestrator" ? unasked(task) : mockAnswer(task) }));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done", JSON.stringify(step));
    assert.deepEqual(runQuestions(store), []);

    // The same for a writer that has nothing to ask: no questions, and then no warning either.
    const quiet = RunStore.create(path.join(t.dir, "runs2"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    const none = new MockClient((task) => ({ text: task.id === WRITER ? '{"questions":[]}' : task.id === "enhance-initial-orchestrator" ? unasked(task) : mockAnswer(task) }));
    const asked = await runToCompletion(quiet, ctx, { client: none, models, concurrency: 3 });
    assert.equal(asked.kind, "done", JSON.stringify(asked));
    assert.deepEqual(runQuestions(quiet), []);
    assert.deepEqual((asked as Extract<Step, { kind: "done" }>).warnings.filter((w) => /question writer/.test(w)), []);
    assert.equal(client.calls.filter((c) => c.id === WRITER).length, 2, "it is asked again once before it is given up");
    const warnings = (step as Extract<Step, { kind: "done" }>).warnings;
    assert.ok(warnings.some((w) => w.includes("the question writer: ") && w.includes("so no follow-up questions were asked")), warnings.join("\n"));
    const synth = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    assert.ok(!synth.user.includes("Unanswered question"), synth.user);
  } finally {
    t.cleanup();
  }
});

test("a question writer whose call fails for a reason that may pass leaves no result, and a later run asks it again", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: ASKING, toolVersion: "test" });
    let down = true;
    const client = new MockClient((task) => {
      if (task.id === WRITER && down) throw new ProviderError("overloaded", "The API is overloaded.");
      return { text: mockAnswer(task) };
    });
    const failed = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(failed.kind, "failed", JSON.stringify(failed));
    assert.ok(!store.exists("enhance/initial/question_writer.json"), "a call that may pass later leaves no placeholder");
    down = false;
    freshTries(store);
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    assert.deepEqual(questionsOf(waiting), ["Who are the users?"]);
  } finally {
    t.cleanup();
  }
});

test("the writer's answer is one JSON object with a list: anything else is asked for again", () => {
  const ok = (raw: string, stop = "") => ingestQuestionWriter(raw, stop);
  assert.deepEqual(ok('{"questions":[]}'), { ok: [] });
  assert.deepEqual(ok('Here they are:\n{"questions":["One?"," Two,\\nover two lines? "]}'), { ok: ["One?", "Two, over two lines?"] });
  const nine = Array.from({ length: MAX_FOLLOW_UP_QUESTIONS + 1 }, (_, i) => `Question ${i + 1}?`);
  assert.deepEqual(ok(JSON.stringify({ questions: nine })), { ok: nine.slice(0, MAX_FOLLOW_UP_QUESTIONS) });
  assert.deepEqual(ok('{"questions":["One?","  ",""]}'), { ok: ["One?"] });
  // A list that holds anything but strings is not "nothing to ask".
  for (const bad of ["", "no questions from me", '["One?"]', '{"questions":"One?"}', '{"question":["One?"]}', '{"questions":["One?"]} {"questions":["Two?"]}',
    '{"questions":[{"question":"Who signs in?"}]}', '{"questions":[["Who signs in?"]]}', '{"questions":["One?",2,null]}']) {
    assert.ok("retry" in ok(bad), bad);
  }
  assert.ok("retry" in ok('{"questions":["One?"]}', "refusal"));
  assert.ok("retry" in ok('{"questions":["One?"]}', "max_tokens"));
});

test("the writer's task is the strong model's, and its input grows only when the screen flagged something", () => {
  const plain = questionWriterTask(IDEA, { overall_security_level: "clean", hard_flags: [], injection_risks: [] });
  assert.equal(plain.id, WRITER);
  assert.equal(plain.role, "enhance_orchestrator");
  assert.equal(plain.user, `What the person wrote:\n\n${IDEA}`);
  assert.equal(plain.system, QUESTION_WRITER_SYSTEM);
  // A screen that failed, declined or was cut off counts as "caution", so the writer is told.
  for (const screen of [{ _failed: true }, { _refused: true }, { overall_security_level: "clean", _truncated: true }, {}, undefined]) {
    const told = questionWriterTask(IDEA, screen);
    assert.ok(told.user.length > plain.user.length && told.user.includes("Input Safety Screen"), JSON.stringify(screen));
    assert.ok(told.system.length > plain.system.length && told.system.includes("did not pass the person's text as clean"), JSON.stringify(screen));
  }
});

test("a run refined by a build from before the question writer keeps its own questions, and no writer is asked", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: ASKING, toolVersion: "test" });
    // What an older build left behind once its first pass was done.
    const specialist = (id: string, value: Record<string, unknown>) => {
      store.writeText(`outputs/enhance-initial-${id}.txt`, JSON.stringify(value));
      store.writeJson(`enhance/initial/${id}.json`, { value, source: "model" });
    };
    specialist("clarity_analyst", { clarity_issues: [], improvements: [] });
    specialist("prompt_security", { overall_security_level: "clean", hard_flags: [], injection_risks: [], safety_concerns: [] });
    specialist("intent_analyst", { inferred_intent: "A to-do app.", questions_for_user: ["Who is it for?"] });
    // The older build kept a question as the model wrote it. It is read back as one line, here as everywhere.
    const old = { enhancement_status: "enhanced", refined_prompt: "A to-do app with sign-in.", follow_up_questions: ["Who is it\nfor?"], changes_made: [], security_flags: [], overall_security_level: "clean", inferred_intent: "A to-do app.", unresolved_assumptions: [] };
    store.writeText("outputs/enhance-initial-orchestrator.txt", JSON.stringify(old));
    store.writeJson("enhance/initial/orchestrator.json", { value: old, source: "model" });

    const step = advance(store, ctx);
    assert.equal(step.kind, "questions", JSON.stringify(step));
    assert.deepEqual(questionsOf(step), ["Who is it for?"]);
    assert.deepEqual(runQuestions(store), ["Who is it for?"]);
    assert.ok(!store.exists(`tasks/${WRITER}.md`), "no writer task was handed out");

    // With its answers recorded, that run is asked no writer either when the first pass has to be refined again:
    // nobody would be shown what a writer asked now.
    writeAnswers(store, [{ question: "Who is it for?", answer: "Two of us." }], false);
    store.remove("enhance/initial/orchestrator.json");
    store.remove("outputs/enhance-initial-orchestrator.txt");
    const again = advance(store, ctx);
    assert.equal(again.kind, "tasks", JSON.stringify(again));
    assert.deepEqual((again as Extract<Step, { kind: "tasks" }>).tasks.map((x) => x.task.id), ["enhance-initial-orchestrator"]);
    assert.ok(!store.exists(`tasks/${WRITER}.md`), "still no writer task");
  } finally {
    t.cleanup();
  }
});

test("the skill's script: the writer's task comes with the first refinement, and answers are matched to its questions", () => {
  const t = tempHome();
  try {
    const opts = { cwd: t.dir, env: { ...t.env, ANTHROPIC_API_KEY: "" } };
    const answerAll = (step: Record<string, unknown>) => {
      for (const task of step.tasks as Array<{ id: string; task_file: string; answer_file: string }>) {
        const md = fs.readFileSync(task.task_file, "utf8");
        const text = task.id === WRITER ? JSON.stringify({ questions: ["Who signs in?", "Can a list be shared?"] }) : mockAnswer(taskFromFile(md));
        fs.writeFileSync(task.answer_file, text);
      }
    };
    let step = cli("bin-skill", ["start", IDEA], opts).json();
    const run = String(step.run);
    assert.deepEqual((step.tasks as Array<{ id: string }>).map((x) => x.id).sort(), ["enhance-initial-clarity_analyst", "enhance-initial-intent_analyst", "enhance-initial-prompt_security"]);
    answerAll(step);
    step = cli("bin-skill", ["next", run], opts).json();
    assert.equal(step.status, "tasks");
    assert.equal(step.title, "Refine the idea and write the follow-up questions");
    const second = step.tasks as Array<{ id: string; tier: string; task_file: string }>;
    assert.deepEqual(second.map((x) => x.id).sort(), ["enhance-initial-orchestrator", WRITER]);
    assert.equal(second.find((x) => x.id === WRITER)?.tier, "strong");
    const writerFile = fs.readFileSync(second.find((x) => x.id === WRITER)?.task_file as string, "utf8");
    assert.ok(writerFile.includes(`What the person wrote:\n\n${IDEA}`), writerFile);
    // A writer whose answer is rejected comes back alone, under a title that names only what is left.
    answerAll(step);
    fs.writeFileSync(path.join(run, "outputs", `${WRITER}.txt`), "Here are my questions: who signs in?");
    step = cli("bin-skill", ["next", run], opts).json();
    assert.equal(step.status, "tasks");
    assert.equal(step.title, "Write the follow-up questions");
    assert.deepEqual((step.tasks as Array<{ id: string }>).map((x) => x.id), [WRITER]);
    answerAll(step);
    step = cli("bin-skill", ["next", run], opts).json();
    assert.equal(step.status, "questions");
    assert.deepEqual(step.questions, ["Who signs in?", "Can a list be shared?"]);

    fs.writeFileSync(String(step.answers_file), JSON.stringify(["Two of us.", ""]));
    step = cli("bin-skill", ["answer", run, "--file", String(step.answers_file)], opts).json();
    assert.equal(step.status, "tasks");
    assert.deepEqual((step.tasks as Array<{ id: string }>).map((x) => x.id), ["enhance-answers-prompt_security"]);
    const screenFile = fs.readFileSync((step.tasks as Array<{ task_file: string }>)[0]?.task_file as string, "utf8");
    assert.ok(screenFile.includes(JSON.stringify({ question: "Who signs in?", answer: "Two of us." })), screenFile);
  } finally {
    t.cleanup();
  }
});
