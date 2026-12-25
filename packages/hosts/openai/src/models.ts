import type { Agent, ModelRef } from "@arnilo/prism";
import { OpenAIHostConfigError, RequestError } from "./errors.js";

/** One model id the endpoint offers. */
export interface ServedModel {
  readonly id: string;
  /** What the run uses; absent for the agent's own model. */
  readonly ref?: ModelRef;
  /** Input kinds the model declares; text only when it declares none. */
  acceptsImages(): boolean;
}

const AGENT_MODEL_ID = "prism";

/** The served models by id. A ref the agent cannot resolve fails at construction, not on the first request. */
export function servedModels(agent: Agent, models: Readonly<Record<string, ModelRef>> | undefined): ReadonlyMap<string, ServedModel> {
  if (models === undefined) {
    const own: ServedModel = { id: AGENT_MODEL_ID, acceptsImages: () => declaresImage(agent.config?.model?.capabilities?.input) };
    return new Map([[own.id, own]]);
  }
  const served = new Map<string, ServedModel>();
  for (const [id, ref] of Object.entries(models)) {
    if (id.length === 0) throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", "models: an id must not be empty");
    let input: readonly string[] | undefined;
    try {
      input = agent.models.resolve(ref).model.capabilities?.input;
    } catch (cause) {
      throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", `models: the agent cannot resolve the model of "${id}"`, { cause });
    }
    served.set(id, { id, ref, acceptsImages: () => declaresImage(input) });
  }
  if (served.size === 0) throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_CONFIG", "models must name at least one model");
  return served;
}

export function modelNamed(models: ReadonlyMap<string, ServedModel>, id: string): ServedModel {
  const model = models.get(id);
  if (!model) throw new RequestError(404, "model_not_found", "The model does not exist", { param: "model" });
  return model;
}

/** The `GET /v1/models` body. */
export function modelList(models: ReadonlyMap<string, ServedModel>, created: number) {
  return { object: "list", data: [...models.keys()].map((id) => ({ id, object: "model", created, owned_by: "prism" })) };
}

function declaresImage(input: readonly string[] | undefined): boolean {
  return input?.includes("image") ?? false;
}
