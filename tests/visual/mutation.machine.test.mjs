import { test } from "node:test";
import assert from "node:assert/strict";
import { MUTATION_SPECS, INITIAL_STATE, reduce, canSubmit, canRunMutation, confirmSatisfied, recallDelta, describeDelta } from "../../client/api/mutation-machine.ts";

test("七种写操作都有规格，且危险分级正确", () => {
  const kinds = ["approve","correct","merge","pin","forget","delete","export"];
  for (const k of kinds) assert.ok(MUTATION_SPECS[k], k + " 缺规格");
  assert.equal(MUTATION_SPECS.forget.danger, "confirm-word");
  assert.equal(MUTATION_SPECS.delete.danger, "confirm-word");
  assert.equal(MUTATION_SPECS.pin.danger, "normal");
  assert.equal(MUTATION_SPECS.forget.confirmWord, "遗忘");
  assert.equal(MUTATION_SPECS.delete.confirmWord, "删除");
  for (const k of kinds) assert.ok(MUTATION_SPECS[k].impact.length > 8, k + " 缺人话影响预览");
});

test("G13：archive/restore/unpin/unforget 补齐规格——可逆操作走 normal 档", () => {
  const added = ["archive", "restore", "unpin", "unforget"];
  for (const k of added) {
    assert.ok(MUTATION_SPECS[k], k + " 缺规格（契约 MemoryMutation 里一直有，面板此前没有按钮）");
    assert.equal(MUTATION_SPECS[k].danger, "normal", k + " 是可逆迁移，不该要求确认词");
    assert.equal(MUTATION_SPECS[k].confirmWord, undefined, k + " 不需要确认词");
    assert.equal(MUTATION_SPECS[k].mutates, true, k + " 是真实写操作");
    assert.ok(MUTATION_SPECS[k].label.length > 1, k + " 缺中文标签");
    assert.ok(MUTATION_SPECS[k].impact.length > 8, k + " 缺人话影响预览");
  }
});

test("G13：十一种写动作全覆盖，状态机对新动作同样开箱即用", () => {
  const all = ["approve","correct","merge","pin","unpin","archive","restore","forget","unforget","delete","export"];
  for (const k of all) assert.ok(MUTATION_SPECS[k], k + " 缺规格");
  const s = reduce(INITIAL_STATE, { type: "open", kind: "archive", memoryId: "m1", currentRevision: 3 });
  assert.equal(s.phase, "confirming");
  assert.equal(canSubmit(s), true, "可逆操作确认即可提交");
  const ok = reduce({ phase: "submitting", kind: "unforget", memoryId: "m1", currentRevision: 2 }, { type: "succeed", revision: 6 });
  assert.equal(ok.phase, "ok");
  assert.equal(ok.currentRevision, 6);
});

test("状态机：open → confirming，普通操作可直接提交", () => {
  const s = reduce(INITIAL_STATE, { type: "open", kind: "pin", memoryId: "m1", currentRevision: 3 });
  assert.equal(s.phase, "confirming");
  assert.equal(canSubmit(s), true);
});

test("危险操作：缺确认词 / 错确认词都不许提交", () => {
  let s = reduce(INITIAL_STATE, { type: "open", kind: "delete", memoryId: "m1", currentRevision: 3 });
  assert.equal(canSubmit(s), false);
  s = reduce(s, { type: "type-confirm", text: "删" });
  assert.equal(canSubmit(s), false);
  s = reduce(s, { type: "type-confirm", text: "删除" });
  assert.equal(canSubmit(s), true);
  assert.equal(confirmSatisfied(s), true);
});

test("状态机：submit 门禁——确认不满足时停在 confirming（不发请求）", () => {
  const s = reduce({ phase: "confirming", kind: "forget", memoryId: "m1", currentRevision: 1, confirmText: "" }, { type: "submit" });
  assert.equal(s.phase, "confirming");
});

test("409 → conflict 终态带当前修订号，且不是 error", () => {
  const s = reduce({ phase: "submitting", kind: "pin", memoryId: "m1", currentRevision: 2 }, { type: "conflict", currentRevision: 5 });
  assert.equal(s.phase, "conflict");
  assert.equal(s.code, "CONFLICT_REVISION");
  assert.equal(s.currentRevision, 5);
  assert.equal(s.noteKey, "conflict.reload-or-resubmit");
});

test("202 → uncertain 终态，noteKey 指向“不重发”", () => {
  const s = reduce({ phase: "submitting", kind: "forget", memoryId: "m1", currentRevision: 2 }, { type: "uncertain" });
  assert.equal(s.phase, "uncertain");
  assert.equal(s.code, "UNCERTAIN_RESULT");
  assert.equal(s.noteKey, "uncertain.do-not-resend");
});

test("500 → error，保留错误码与消息", () => {
  const s = reduce({ phase: "submitting", kind: "pin", memoryId: "m1", currentRevision: 2 }, { type: "fail", code: "BACKEND_ERROR", message: "x" });
  assert.equal(s.phase, "error");
  assert.equal(s.code, "BACKEND_ERROR");
  assert.equal(s.message, "x");
});

test("成功 → ok 且修订号用服务端返回值", () => {
  const s = reduce({ phase: "submitting", kind: "pin", memoryId: "m1", currentRevision: 2 }, { type: "succeed", revision: 9 });
  assert.equal(s.phase, "ok");
  assert.equal(s.currentRevision, 9);
});

test("recallDelta：改前在注入、改后不在且有归因 → affected", () => {
  const d = recallDelta("m1", { injected: [{ memoryId: "m1" }, { memoryId: "m2" }] }, { injected: [{ memoryId: "m2" }], candidates: [{ memoryId: "m1", dropped: "forgotten" }] });
  assert.equal(d.verdict, "affected");
  assert.equal(d.droppedReason, "forgotten");
  assert.match(describeDelta(d), /归因：forgotten/);
});

test("recallDelta：改前改后都在注入 → unaffected（不能假装成功）", () => {
  const d = recallDelta("m1", { injected: [{ memoryId: "m1" }] }, { injected: [{ memoryId: "m1" }] });
  assert.equal(d.verdict, "unaffected");
});

test("recallDelta：没有改前快照 → unknown，而不是“没影响”", () => {
  assert.equal(recallDelta("m1", undefined, { injected: [] }).verdict, "unknown");
  assert.equal(recallDelta("m1", undefined, undefined).verdict, "unknown");
});

// ── m108（GLM #6）：发请求前的最后门禁 canRunMutation ────────────────────────
// canSubmit 管"确认了没有"，canRunMutation 管"请求本身成不成立"——两道门缺一不可。

test("m108 门禁：merge 没有 memoryIds 不许发（点下去只会换来 400/500）", () => {
  const none = canRunMutation({ kind: "merge", memoryId: "m1", draft: "" });
  assert.equal(none.ok, false);
  assert.match(none.reason, /memoryIds/, "停用原因必须点名缺的东西（tooltip 直接渲染）");

  // 目标里混进自身/空串：剔除后为空 → 一样拦（自己并自己是残缺请求）
  const selfOnly = canRunMutation({ kind: "merge", memoryId: "m1", draft: "", mergeTargetIds: ["m1", ""] });
  assert.equal(selfOnly.ok, false);

  const ok = canRunMutation({ kind: "merge", memoryId: "m1", draft: "", mergeTargetIds: ["m2"] });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, undefined);
});

test("m108 门禁：correct 空草稿 / 与当前正文一致 都不许发（no-op 修订号 +1）", () => {
  const empty = canRunMutation({ kind: "correct", memoryId: "m1", draft: "   " });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /纠正需要新内容/);

  // 前后空白不算改动
  const unchanged = canRunMutation({ kind: "correct", memoryId: "m1", draft: "  林晚会修古籍。 ", currentContent: "林晚会修古籍。" });
  assert.equal(unchanged.ok, false);
  assert.match(unchanged.reason, /空转一次修订/);

  // 未提供当前正文（老调用点）：只拦空草稿，不拦“可能没改”——未知不冒充
  const noReference = canRunMutation({ kind: "correct", memoryId: "m1", draft: "新内容" });
  assert.equal(noReference.ok, true);

  const changed = canRunMutation({ kind: "correct", memoryId: "m1", draft: "新内容", currentContent: "旧内容" });
  assert.equal(changed.ok, true);
});

test("m108 门禁：其余动作不受 correct/merge 两道门影响（回归保护）", () => {
  for (const kind of ["approve", "pin", "unpin", "archive", "restore", "forget", "unforget", "delete", "export"]) {
    const gate = canRunMutation({ kind, memoryId: "m1", draft: "" });
    assert.equal(gate.ok, true, kind + " 不该被 correct/merge 门禁拦住");
  }
});
