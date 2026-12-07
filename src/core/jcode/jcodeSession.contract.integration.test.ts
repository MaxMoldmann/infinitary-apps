import { afterAll, beforeAll, vi } from "vitest";
import { jcodeContractWorld } from "../../../tests/helpers/jcodeContractWorld";
import { type StubApi, startJcodeStub } from "../../../tests/helpers/jcodeStub";
import { describeSessionContract } from "../../../tests/helpers/sessionContract";

/**
 * Jcode's harness for the session contract: the real daemon, in a private
 * instance of its own, on a stub OpenAI-compatible provider. The crewmate's
 * cases are the ones this step of the Jcode plan serves (the plan the
 * captain approved on the INA-7 card); the question's one-shot and the first
 * mate's seat are later steps and the factory refuses them.
 *
 * A case launches one daemon and stops it again, which is the measured work
 * the budget is sized to (`docs/test-cohorts.md`).
 */

vi.setConfig({ testTimeout: 90_000 });

let api: StubApi;

beforeAll(async () => {
  api = await startJcodeStub();
});

afterAll(async () => {
  await api.close();
});

describeSessionContract({
  name: "Jcode, real daemon, against a stub provider",
  backend: "jcode",
  roles: ["crewmate"],
  world: () => jcodeContractWorld(api),
});
