import { fixture } from "./fixture.js";

// Separate from the domain-coverage dataset. The second market must NOT be the first option:
// a mismatched controlled value can silently make the browser display the first prompt.
export function draftDataset(first, row, id) {
  const second = {
    ...first,
    id: "abcdef00-0000-4000-8000-0000000000de",
    revision: 3,
    data: {
      ...first.data,
      prompt: "Who offers move-out cleaning in Bristol? (synthetic fixture prompt)",
      market: "GB — Bristol",
      language: "en",
    },
  };
  return {
    prompts: [first, second],
    answers: [
      row(id.a1, {
        rawAnswer: "Synthetic study observation",
        // Readable opaque provenance, deliberately incomplete. Never an ordinary correction.
        captureContext: { location: { collectionCountry: "PL" } },
      }),
      row(
        id.b1,
        {
          promptId: second.id.toUpperCase(),
          promptRevision: second.revision,
          rawAnswer: "Synthetic saved answer for Bristol",
          citations: ["https://example.org/bristol"],
        },
        second,
      ),
    ],
  };
}

const blank = {
  surface: "",
  method: "",
  modelVersion: "",
  capturedAt: "",
  sourceUrl: "",
  cost: "",
  mode: "consumer-web",
  status: "complete",
  rawAnswer: "",
  citations: "",
  failure: "",
  citationsComplete: false,
};
const filled = {
  surface: "Synthetic search interface",
  method: "Manual synthetic capture",
  modelVersion: "synthetic-2",
  capturedAt: "2026-08-15T11:23:00+01:00",
  sourceUrl: "https://example.org/source",
  cost: "0.03",
  mode: "search",
  status: "truncated",
  rawAnswer: "Synthetic draft for Bristol\nwith a second line.",
  citations: "https://example.org/one\nhttps://example.org/two",
  failure: "Synthetic truncation",
  citationsComplete: true,
};

// Use the native setter so React's controlled input tracking sees a user-like value change.
function change(control, value) {
  if (!control || control.matches(":disabled")) throw Error("Missing or disabled input");
  if (control.type === "checkbox") {
    if (control.checked !== value) control.click();
    return;
  }
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), "value").set.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

export async function checkDraft({ panel, step, waitFor, assert, eq, tick }, dataset) {
  const [first, second] = dataset.prompts.map((p) => p.id + ":" + p.revision);
  const form = () => panel()?.querySelector("form[data-answer-entry]");
  const prompt = () => form()?.querySelector("select[data-answer-prompt]");
  const field = (name) => form().elements.namedItem(name);
  // Radix portals the confirmation outside the answer panel. Wait for the old portal
  // to unmount after each action so its exit animation cannot satisfy the next check.
  const dialog = () => document.querySelector('[role="alertdialog"]');
  const stay = () => dialog()?.querySelector("button[data-answer-stay]");
  const discard = () => dialog()?.querySelector("button[data-answer-discard]");
  const cancel = () => panel().querySelector("button[data-answer-cancel]");
  const refresh = () => panel().querySelector("button[data-answer-refresh]:enabled");
  const exportButton = () => panel().querySelector("button[data-answer-export]");
  const save = () => form()?.querySelector('button[type="submit"]:enabled');
  const alert = () => panel().querySelector('[role="alert"]');
  const coverage = () => panel().querySelector("[data-domain-coverage]");
  const history = () => panel().querySelector("[data-panel-record], [data-answer-correct]");
  async function reload(ready, description) {
    const before = fixture.invoked.length;
    const button = await waitFor(refresh, "enabled Refresh button");
    button.click();
    await waitFor(
      () =>
        fixture.invoked.slice(before).some((call) => call.read && call.projectId === "p") &&
        refresh() &&
        ready(),
      description,
    );
  }
  const recovered = () =>
    !alert() &&
    coverage() &&
    history() &&
    exportButton()?.matches(":enabled") &&
    prompt()?.value === second &&
    save();
  const read = () =>
    Object.fromEntries(
      Object.keys(blank).map((name) => {
        const control = field(name);
        return [name, control.type === "checkbox" ? control.checked : control.value];
      }),
    );
  function verify(key, expected, message) {
    eq(prompt().value, key, message + " prompt and revision");
    eq(read(), expected, message + " field values");
    assert(!dialog(), message + " left a pending switch");
  }
  async function waitForDecision() {
    await waitFor(() => stay() && discard(), "Stay and Discard controls");
    assert(!stay().matches(":disabled") && !discard().matches(":disabled"), "Unavailable decision");
  }
  async function requestSwitch(target) {
    change(prompt(), target);
    await waitForDecision();
  }
  async function requestAction(button) {
    assert(button && !button.matches(":disabled"), "Correction action unavailable");
    button.click();
    await waitForDecision();
  }
  async function decide(action) {
    if (action === "Escape") {
      stay().focus();
      await tick();
      assert(dialog()?.contains(document.activeElement), "Focus outside the pending decision");
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    } else {
      action.click();
    }
    await waitFor(() => !dialog(), "pending decision to close");
  }

  await step("A clean prompt change opens the other market directly", async () => {
    await waitFor(prompt, "answer form");
    eq(
      [...prompt().options].map((o) => o.value),
      [first, second],
      "two synthetic prompts",
    );
    verify(first, blank, "Initial");
    change(prompt(), second);
    await tick();
    verify(second, blank, "Clean switch");
  });

  await step(
    "A failed refresh hides stale evidence and retry restores the dirty draft",
    async () => {
      for (const [name, value] of Object.entries(filled)) change(field(name), value);
      await tick();
      verify(second, filled, "Before refresh");
      assert(recovered(), "Expected coverage, history, export and save before failure");
      try {
        fixture.variant = "error";
        await reload(alert, "failed refresh and enabled retry");
        assert(!coverage() && !history(), "Stale evidence remains after refresh failed");
        assert(exportButton()?.matches(":disabled"), "Stale evidence export still enabled");
        assert(!save(), "Save enabled during failed refresh");
      } finally {
        fixture.variant = "ready";
        await reload(recovered, "evidence and form after successful retry");
      }
      verify(second, filled, "Retry");
    },
  );

  await step("A missing prompt disables the draft until its exact revision returns", async () => {
    try {
      // Replace the in-memory response. Keep the original and the saved answer snapshots intact.
      fixture.datasets.p = { ...dataset, prompts: dataset.prompts.slice(0, 1) };
      await reload(
        () => prompt()?.value === "" && exportButton()?.matches(":enabled"),
        "successful read with the selected prompt missing",
      );
      verify("", filled, "Prompt missing");
      eq(
        [...prompt().options].map((o) => o.value),
        ["", first],
        "No fallback to first market",
      );
      assert(form().querySelector("fieldset:disabled") && !save(), "Unavailable draft is editable");
    } finally {
      fixture.datasets.p = dataset;
      await reload(recovered, "original prompt revision available again");
    }
    verify(second, filled, "Prompt restored");
  });

  await step("Stay keeps the original market and the whole draft", async () => {
    await requestSwitch(first);
    eq(prompt().value, second, "Pending switch must keep the original market");
    eq(read(), filled, "Pending switch must keep all fields");
    await decide(stay());
    verify(second, filled, "Stay");
  });

  await step("Escape closes the prompt decision without losing the draft", async () => {
    await requestSwitch(first);
    await decide("Escape");
    verify(second, filled, "Escape");
  });

  await step("Discard resets all fields under the requested market", async () => {
    await requestSwitch(first);
    await decide(discard());
    verify(first, blank, "Discard");
  });

  await step("Each field alone protects an unfinished draft", async () => {
    let current = first;
    for (const [name, value] of Object.entries(filled)) {
      change(field(name), value);
      const target = current === first ? second : first;
      try {
        await requestSwitch(target);
        eq(prompt().value, current, "Pending market");
        eq(read(), { ...blank, [name]: value }, "Single edited field");
        await decide(discard());
        verify(target, blank, name);
      } catch (error) {
        throw Error(name + " only: " + error.message);
      }
      current = target;
    }
    return Object.keys(filled);
  });

  await step("A study record cannot be corrected as an ordinary answer", async () => {
    const records = panel().querySelectorAll("[data-panel-record]");
    eq(records.length, 1, "one marked study record");
    const record = records[0].closest("details");
    assert(record?.textContent.includes(dataset.answers[0].id), "Wrong study record");
    const button = record.querySelector("button[data-answer-correct]");
    assert(!button || button.matches(":disabled"), "Ordinary correction enabled on study record");
  });

  const saved = dataset.answers[1];
  const correct = () => {
    const record = [...panel().querySelectorAll("details")].find((d) =>
      d.textContent.includes(saved.id),
    );
    assert(record, "Ordinary record unavailable");
    record.open = true;
    return record.querySelector("button[data-answer-correct]");
  };
  const original = {
    ...blank,
    surface: saved.input.surface,
    method: saved.input.method,
    modelVersion: saved.input.modelVersion,
    capturedAt: saved.input.capturedAt,
    rawAnswer: saved.input.rawAnswer,
    citations: saved.input.citations.join("\n"),
    citationsComplete: true,
  };
  const draft = { ...blank, rawAnswer: "New unsaved Gdańsk answer" };
  await step("Correct protects an unsaved answer until Discard", async () => {
    change(field("rawAnswer"), draft.rawAnswer);
    await requestAction(correct());
    await decide(stay());
    verify(first, draft, "Stay before correction");
    assert(!prompt().disabled && !cancel(), "Correction opened before Discard");
  });

  await step(
    "Discard opens the uppercase-ID correction on the locked second market and revision",
    async () => {
      await requestAction(correct());
      await decide(discard());
      await waitFor(() => prompt()?.disabled && cancel(), "locked correction prompt");
      verify(second, original, "Correction");
    },
  );

  await step("Cancel protects an edited correction on Escape and Stay", async () => {
    const edited = {
      ...original,
      rawAnswer: "Edited Bristol correction",
      citationsComplete: false,
    };
    change(field("rawAnswer"), edited.rawAnswer);
    change(field("citationsComplete"), false);
    for (const action of ["Escape", "Stay"]) {
      await requestAction(cancel());
      await decide(action === "Escape" ? action : stay());
      verify(second, edited, action + " during cancellation");
      assert(prompt().disabled && cancel(), "Edited correction lost its locked prompt");
    }
  });

  await step("Cancel with Discard returns to the empty, unlocked form", async () => {
    await requestAction(cancel());
    await decide(discard());
    await waitFor(() => !prompt()?.disabled && !cancel(), "new answer form");
    verify(first, blank, "Cancelled correction");
  });
}
