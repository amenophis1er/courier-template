import { describe, it, expect } from "vitest";
import { pickEventsQueue } from "../src/domains";
import { queueKind } from "../src/jobs/queue";

/** The deploy form prefixes queue names with the project's: Ownsend finds its events queue by what it consumes. */
describe("pickEventsQueue", () => {
  const q = (name: string, script?: string) => ({ queue_id: name, queue_name: name, consumers: script ? [{ script }] : [] });
  it("takes the template's name when that is what this Worker consumes", () => {
    expect(pickEventsQueue([q("ownsend-jobs", "ownsend"), q("ownsend-events", "ownsend"), q("ownsend-events-dlq", "ownsend")], "ownsend")?.queue_name).toBe("ownsend-events");
  });
  it("finds a renamed queue (deploy form prefix) by its consumer, never the dead-letter queue", () => {
    const qs = [q("ownsend-events-dlq"), q("ownsend-acme-events-dlq", "ownsend-acme"), q("ownsend-acme-events", "ownsend-acme"), q("ownsend-acme-jobs", "ownsend-acme")];
    expect(pickEventsQueue(qs, "ownsend-acme")?.queue_name).toBe("ownsend-acme-events");
  });
  it("prefers its own queue over a leftover ownsend-events another Worker (or none) consumes", () => {
    expect(pickEventsQueue([q("ownsend-events", "someone"), q("acme-events", "acme")], "acme")?.queue_name).toBe("acme-events");
  });
  it("falls back to the template's name before the Worker consumes anything, else nothing", () => {
    expect(pickEventsQueue([q("ownsend-events")], "ownsend")?.queue_name).toBe("ownsend-events");
    expect(pickEventsQueue([q("other-events", "other")], "ownsend")).toBeUndefined();
  });
});

describe("queueKind", () => {
  it("reads the kind from the end of the name, prefixed or not", () => {
    expect(["ownsend-events", "ownsend-acme-events", "ownsend-jobs", "acme-jobs", "ownsend-events-dlq", "x-jobs-dlq", "other-app"].map(queueKind))
      .toEqual(["events", "events", "jobs", "jobs", "dlq", "dlq", null]);
  });
});

describe("pickEventsQueue and queueKind edges", () => {
  const q = (name: string, c?: Record<string, string>) => ({ queue_id: name, queue_name: name, consumers: c ? [c] : [] });
  it("matches consumers by script, script_name or service, under any of the Worker's names", () => {
    expect(pickEventsQueue([q("a-events", { service: "acme" })], ["ownsend", "acme"])?.queue_name).toBe("a-events");
    expect(pickEventsQueue([q("a-events", { script_name: "acme" })], "acme")?.queue_name).toBe("a-events");
  });
  it("needs a separator before events, and prefers the template name among its own", () => {
    expect(pickEventsQueue([q("xevents", { script: "w" })], "w")).toBeUndefined();
    expect(pickEventsQueue([q("w-events", { script: "w" }), q("ownsend-events", { script: "w" })], "w")?.queue_name).toBe("ownsend-events");
  });
  it("queueKind refuses look-alikes", () => {
    expect(["xevents", "fooevents-dlq", "x-dlq", "jobs", "events"].map(queueKind)).toEqual([null, null, null, "jobs", "events"]);
  });
});
