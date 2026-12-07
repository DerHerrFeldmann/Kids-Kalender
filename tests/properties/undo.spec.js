// Model-based property test of undo (app-editing.js: setOwner, applyBrush,
// beginUndoBatch/commitUndoBatch as a paint drag uses them, undoLastAction).
// Node only: the app scripts run in a vm context with the DOM-facing calls
// (render, applyOwnerVisual, refreshChrome, onLocalChange) stubbed.
//
// | function        | invariant                                                              | generator                    | bug found |
// |-----------------|------------------------------------------------------------------------|------------------------------|-----------|
// | undoLastAction  | undo is the inverse of the last gesture: entries and splitOrder are    | random start state, up to 60 | no        |
// |                 | exactly as before it (a whole drag batch at once); with more than 20   | taps / drags / undos over 7  |           |
// |                 | gestures only the last 20 can be undone; with none left, undo is a     | days across a month end and  |           |
// |                 | no-op                                                                  | the March DST switch         |           |
//
// The model is a stack of snapshots taken before each gesture (capped at
// UNDO_STACK_LIMIT), not a re-implementation of the brush logic. A drag
// visits each day once (paintCell dedupes) and combines like paintCell.
// Runs: 500 (~2 s).
const { test, expect } = require("@playwright/test");
const fc = require("fast-check");
const { loadAppScripts } = require("../support/app-source");
const { assertProperty } = require("../support/property");

const NUM_RUNS = 500;
const DAYS = ["2026-03-27", "2026-03-28", "2026-03-29", "2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02"];

const brush = fc.constantFrom("p1", "p2");
const day = fc.constantFrom(...DAYS);
const gesture = fc.oneof(
  fc.record({ type: fc.constant("tap"), day, brush }),
  fc.record({ type: fc.constant("drag"), days: fc.uniqueArray(day, { maxLength: 7 }), brush })
);
const command = fc.oneof({ weight: 3, arbitrary: gesture }, { weight: 1, arbitrary: fc.constant({ type: "undo" }) });
const startState = fc.record({
  entries: fc.dictionary(day, fc.constantFrom("p1", "p2", "both"), { maxKeys: 7 }),
  splitOrder: fc.dictionary(day, fc.constantFrom("p1", "p2"), { maxKeys: 7 }),
});

const plain = (value) => JSON.parse(JSON.stringify(value));

test.describe("undo", () => {
  test("restores exactly the state before the last gesture, up to 20 gestures back", () => {
    const app = loadAppScripts(["app-model.js", "app-storage.js", "app-editing.js"], {
      isReadOnly: () => false,
      render() {},
      applyOwnerVisual() {},
      refreshChrome() {},
      onLocalChange() {},
    });
    const state = app.evaluate("state");
    const limit = app.evaluate("UNDO_STACK_LIMIT");
    const { applyBrush, setOwner, nextOwner, ownerAt, parseDateKey, beginUndoBatch, commitUndoBatch, undoLastAction } =
      app.context;
    const snapshot = () => plain({ entries: state.entries, splitOrder: state.splitOrder });

    assertProperty(
      fc.property(startState, fc.array(command, { maxLength: 60 }), (start, commands) => {
        app.evaluate("undoStack = []; currentUndoBatch = null;");
        state.entries = { ...start.entries };
        state.splitOrder = { ...start.splitOrder };
        const model = [];
        for (const cmd of commands) {
          if (cmd.type === "undo") {
            const before = snapshot();
            undoLastAction();
            expect(snapshot()).toEqual(model.length ? model.pop() : before);
          } else {
            const before = snapshot();
            state.activeBrush = cmd.brush;
            if (cmd.type === "tap") {
              applyBrush(parseDateKey(cmd.day), null);
            } else {
              beginUndoBatch();
              for (const key of cmd.days) {
                const date = parseDateKey(key);
                setOwner(date, nextOwner(ownerAt(date), cmd.brush));
              }
              commitUndoBatch();
            }
            // An empty drag records nothing.
            if (cmd.type === "tap" || cmd.days.length > 0) {
              model.push(before);
              if (model.length > limit) model.shift();
            }
          }
          expect(app.evaluate("undoStack.length")).toBe(model.length);
        }
      }),
      NUM_RUNS
    );
  });
});
