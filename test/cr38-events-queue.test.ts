import { describe, it, expect } from "vitest";
import { pickEventsQueue } from "../src/domains";
import { queueKind } from "../src/jobs/queue";

/** The deploy form prefixes queue names with the project's: Ownsend finds its events queue by what it consumes. */
describe("pickEventsQueue", () => {
  const q = (name: string, script?: string) => ({ queue_id: name, queue_name: name, consumers: script ? [{ script }] : [] });
  it("takes the template's name when that is what this Worker consumes", () => {
    expect(pickEventsQueue([q("courier-jobs", "courier"), q("courier-events", "courier"), q("courier-events-dlq", "courier")], "courier")?.queue_name).toBe("courier-events");
  });
  it("finds a renamed queue (deploy form prefix) by its consumer, never the dead-letter queue", () => {
    const qs = [q("courier-events-dlq"), q("courier-acme-events-dlq", "courier-acme"), q("courier-acme-events", "courier-acme"), q("courier-acme-jobs", "courier-acme")];
    expect(pickEventsQueue(qs, "courier-acme")?.queue_name).toBe("courier-acme-events");
  });
  it("prefers its own queue over a leftover courier-events another Worker (or none) consumes", () => {
    expect(pickEventsQueue([q("courier-events", "someone"), q("acme-events", "acme")], "acme")?.queue_name).toBe("acme-events");
  });
  it("falls back to the template's name before the Worker consumes anything, else nothing", () => {
    expect(pickEventsQueue([q("courier-events")], "courier")?.queue_name).toBe("courier-events");
    expect(pickEventsQueue([q("other-events", "other")], "courier")).toBeUndefined();
  });
});

describe("queueKind", () => {
  it("reads the kind from the end of the name, prefixed or not", () => {
    expect(["courier-events", "courier-acme-events", "courier-jobs", "acme-jobs", "courier-events-dlq", "x-jobs-dlq", "other-app"].map(queueKind))
      .toEqual(["events", "events", "jobs", "jobs", "dlq", "dlq", null]);
  });
});

describe("pickEventsQueue and queueKind edges", () => {
  const q = (name: string, c?: Record<string, string>) => ({ queue_id: name, queue_name: name, consumers: c ? [c] : [] });
  it("matches consumers by script, script_name or service, under any of the Worker's names", () => {
    expect(pickEventsQueue([q("a-events", { service: "acme" })], ["courier", "acme"])?.queue_name).toBe("a-events");
    expect(pickEventsQueue([q("a-events", { script_name: "acme" })], "acme")?.queue_name).toBe("a-events");
  });
  it("needs a separator before events, and prefers the template name among its own", () => {
    expect(pickEventsQueue([q("xevents", { script: "w" })], "w")).toBeUndefined();
    expect(pickEventsQueue([q("w-events", { script: "w" }), q("courier-events", { script: "w" })], "w")?.queue_name).toBe("courier-events");
  });
  it("queueKind refuses look-alikes", () => {
    expect(["xevents", "fooevents-dlq", "x-dlq", "jobs", "events"].map(queueKind)).toEqual([null, null, null, "jobs", "events"]);
  });
});
