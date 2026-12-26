// Unit tests run worker modules under Bun: stub the Workers runtime module they import.
import { mock } from "bun:test";
import "./support/no-provider-network";

mock.module("cloudflare:workers", () => ({
  WorkflowEntrypoint: class {},
  WorkerEntrypoint: class {
    constructor(protected ctx: unknown, protected env: unknown) {}
  },
}));
