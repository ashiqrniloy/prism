import { createHmac } from "node:crypto";
import { createEnvRefCredentialResolver, type EvaluationRecord } from "@arnilo/prism";
import { EvalError } from "./errors.js";
import { SAMPLE_RATIO_MISMATCH_P } from "./limits.js";
import { benjaminiHochberg, chiSquareSurvival, estimateOnline, pairedPermutationTest, unpairedPermutationTest } from "./stats.js";
import type {
  AnalyzeOnlineExperimentOptions,
  ArmAssignment,
  AssignArmOptions,
  EvaluationSamplingMetadata,
  ExperimentArm,
  OnlineArmComparison,
  OnlineExperimentReport,
} from "./types.js";

/** One unit's records of one arm, as a single weighted observation. */
interface UnitValue {
  readonly mean: number;
  readonly sampling: EvaluationSamplingMetadata;
}

/** Assign a unit to an arm. The same experiment, unit, arms and salt give the same arm in every process. */
export async function assignArm(options: AssignArmOptions): Promise<ArmAssignment> {
  const { experimentId, unitId, arms } = options;
  assertArms(arms);
  if (!experimentId || !unitId) throw fail("experimentId and unitId must not be empty");
  const salt = await resolveSalt(options);
  // A JSON array, not a joined string: ("x/y", "z") and ("x", "y/z") are different units.
  const mac = (label: string) =>
    createHmac("sha256", salt)
      .update(JSON.stringify([label, experimentId, unitId]))
      .digest();
  const share = mac("arm").readUIntBE(0, 6) / 2 ** 48;
  let reached = 0;
  // The weights may sum to a hair under 1, so the last arm takes what is left.
  const arm = arms.find(({ weight }, index) => {
    reached += weight;
    return share < reached || index === arms.length - 1;
  })!;
  return { arm: arm.id, unit: mac("unit").toString("hex") };
}

/** Compare the arms of an online experiment over one value per unit. */
export function analyzeOnlineExperiment(
  records: readonly EvaluationRecord[],
  options: AnalyzeOnlineExperimentOptions,
): OnlineExperimentReport {
  const { experimentId, scorerId, arms, paired = false, seed = 0, resamples } = options;
  assertArms(arms);
  const { grouped, excluded } = groupUnits(records, options);
  if (!paired) assertOneArmPerUnit(grouped);
  // Assigned units, not scored ones: which runs are scored may depend on their outcome. With `paired`, every unit
  // is in every arm by design.
  const srmPValue = paired ? 1 : sampleRatioPValue(grouped);
  const draws = { seed, ...(resamples === undefined ? {} : { resamples }) };

  const analyzed = grouped.map(({ id, weight, units }) => {
    if (units.size === 0) throw fail(`arm ${JSON.stringify(id)} has no unit with a scored record`);
    const rows = [...units.values()].map((value, index) => unitRecord(scorerId, value, index));
    return { id, weight, units, estimate: estimateOnline(rows, draws) };
  });

  const control = analyzed[0]!;
  const compared = analyzed.slice(1).map((arm) => ({
    arm: arm.id,
    control: control.id,
    ...(paired
      ? comparePaired(arm.units, control.units, grouped, draws)
      : {
          difference: arm.estimate.mean - control.estimate.mean,
          pValue: unpairedPValue(arm.units, control.units, draws),
          test: "unpaired_permutation" as const,
        }),
  }));
  const qValues = benjaminiHochberg(compared.map(({ pValue }) => pValue));

  return {
    experimentId,
    scorerId,
    arms: analyzed.map(({ id, units, estimate }) => ({ id, units: units.size, estimate })),
    comparisons: compared.map((comparison, index) => ({ ...comparison, qValue: qValues[index]! })),
    excluded,
    srmPValue,
    warnings: srmPValue < SAMPLE_RATIO_MISMATCH_P ? ["sample_ratio_mismatch"] : [],
  };
}

type Units = ReadonlyMap<string, UnitValue>;
type ArmUnits = ExperimentArm & {
  /** Units with a scored record. */
  readonly units: Units;
  /** Units with any record: scored, sampled out or failed. */
  readonly assigned: ReadonlySet<string>;
};
type Draws = { readonly seed: number; readonly resamples?: number };
type Compared = Pick<OnlineArmComparison, "difference" | "pValue" | "test">;

function fail(message: string): EvalError {
  return new EvalError(message, "ERR_PRISM_EVAL_ONLINE_EXPERIMENT");
}

function assertArms(arms: readonly ExperimentArm[]): void {
  if (arms.length < 2 || arms.some(({ id }) => !id) || new Set(arms.map(({ id }) => id)).size !== arms.length) {
    throw fail("an experiment needs at least two arms with unique ids");
  }
  const total = arms.reduce((sum, { weight }) => sum + weight, 0);
  if (arms.some(({ weight }) => !(weight > 0)) || !(Math.abs(total - 1) <= 1e-9)) {
    throw fail("arm weights must be above 0 and sum to 1");
  }
}

/** The errors never repeat the ref: a mistaken literal would be the salt itself. */
async function resolveSalt({ salt, credentials = createEnvRefCredentialResolver(), signal }: AssignArmOptions): Promise<string> {
  if (!/^(env|keyring):./.test(salt)) throw fail("salt must be a secret ref (env: or keyring:), not a literal");
  const secret = await credentials.resolve(salt, { package: "@arnilo/prism-hosts/evals", ...(signal === undefined ? {} : { signal }) });
  if (!secret?.value.trim()) throw fail("the salt ref did not resolve");
  return secret.value;
}

function sampleRatioPValue(grouped: readonly ArmUnits[]): number {
  const total = grouped.reduce((sum, { assigned }) => sum + assigned.size, 0);
  if (total === 0) return 1;
  const statistic = grouped.reduce((sum, { weight, assigned }) => sum + (assigned.size - total * weight) ** 2 / (total * weight), 0);
  return chiSquareSurvival(statistic, grouped.length - 1);
}

/** Records by arm and unit, each unit with a scored record reduced to one value. Arms keep their order. */
function groupUnits(
  records: readonly EvaluationRecord[],
  { experimentId, scorerId, arms }: AnalyzeOnlineExperimentOptions,
): { grouped: readonly ArmUnits[]; excluded: number } {
  const rowsByArm = new Map(arms.map(({ id }) => [id, new Map<string, EvaluationRecord[]>()]));
  let excluded = 0;
  for (const record of records) {
    if (record.experimentId !== experimentId || record.scorerId !== scorerId) continue;
    const { arm, unit } = record.metadata ?? {};
    const inArm = typeof arm === "string" ? rowsByArm.get(arm) : undefined;
    const known = inArm && typeof unit === "string" && unit;
    if (!known || record.status !== "scored") excluded += 1;
    if (!known) continue;
    const rows = inArm.get(unit);
    if (rows) rows.push(record);
    else inArm.set(unit, [record]);
  }
  const grouped = arms.map((arm) => {
    const byUnit = [...(rowsByArm.get(arm.id) ?? [])];
    return {
      ...arm,
      assigned: new Set(byUnit.map(([unit]) => unit)),
      units: new Map(byUnit.filter(([, rows]) => rows.some(isScored)).map(([unit, rows]) => [unit, unitValue(rows)])),
    };
  });
  return { grouped, excluded };
}

const isScored = ({ status }: EvaluationRecord) => status === "scored";
const samplingOf = ({ metadata }: EvaluationRecord) => metadata?.sampling as EvaluationSamplingMetadata | undefined;

/**
 * One value for a unit: the mean of its scored records, weighted by their sampling probability. The unit counts
 * with the probability that at least one of its runs was sampled, so its sampled-out runs count here too. A scored
 * record without sampling metadata was scored for certain.
 */
function unitValue(records: readonly EvaluationRecord[]): UnitValue {
  const rows = records.filter(isScored).map((record) => ({
    ...record,
    metadata: { sampling: samplingOf(record) ?? { stratum: "default", probability: 1 } },
  }));
  // One resample: only the mean, the strata and the validation of the records are used.
  const { mean, byStratum } = estimateOnline(rows, { resamples: 1 });
  const [stratum = "default", ...more] = Object.keys(byStratum);
  // One draw per run, however many of its steps have a record.
  const draws = new Map(rows.map((row) => [row.runId ?? row.id, row.metadata.sampling.probability]));
  for (const record of records) {
    const sampling = record.status === "skipped" ? samplingOf(record) : undefined;
    if (sampling) draws.set(record.runId ?? record.id, sampling.probability);
  }
  const [only = 1, ...others] = draws.values();
  const probability = others.length ? 1 - others.reduce((missed, value) => missed * (1 - value), 1 - only) : only;
  return { mean, sampling: { stratum: more.length ? "mixed" : stratum, probability } };
}

function unitRecord(scorerId: string, { mean, sampling }: UnitValue, index: number): EvaluationRecord {
  return { id: String(index), scorerId, status: "scored", score: mean, sampled: true, createdAt: "", metadata: { sampling } };
}

function assertOneArmPerUnit(grouped: readonly ArmUnits[]): void {
  const seen = new Set<string>();
  for (const { assigned } of grouped) {
    for (const unit of assigned) {
      if (seen.has(unit)) throw fail("a unit has records in more than one arm; set paired to compare units with themselves");
      seen.add(unit);
    }
  }
}

/** The test weighs units as the estimates do, so the p-value belongs to the reported difference. */
function unpairedPValue(arm: Units, control: Units, draws: Draws): number {
  const [a, b] = [[...arm.values()], [...control.values()]];
  const mean = (unit: UnitValue) => unit.mean;
  const weight = (unit: UnitValue) => 1 / unit.sampling.probability;
  return unpairedPermutationTest(a.map(mean), b.map(mean), { ...draws, weights: { a: a.map(weight), b: b.map(weight) } });
}

function comparePaired(arm: Units, control: Units, grouped: readonly ArmUnits[], draws: Draws): Compared {
  // A unit is compared when every arm sampled it, so it counts for 1 / the product of its arms' probabilities.
  const pairs = [...arm].flatMap(([unit, { mean }]) => {
    const baseline = control.get(unit);
    const inArms = grouped.flatMap(({ units }) => units.get(unit) ?? []);
    if (!baseline || inArms.length < grouped.length) return [];
    return [{ difference: mean - baseline.mean, weight: inArms.reduce((product, { sampling }) => product / sampling.probability, 1) }];
  });
  if (pairs.length === 0) throw fail("a paired analysis needs units with a scored record in every arm");
  const weighted = pairs.map(({ difference, weight }) => difference * weight);
  return {
    difference: weighted.reduce((sum, value) => sum + value, 0) / pairs.reduce((sum, { weight }) => sum + weight, 0),
    pValue: pairedPermutationTest(weighted, draws),
    test: "paired_permutation",
  };
}
