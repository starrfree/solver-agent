import { config as loadDotenv } from "dotenv";
import { z } from "zod";

loadDotenv();

const EnvSchema = z.object({
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  MONGODB_DB: z.string().min(1, "MONGODB_DB is required"),

  OPENAI_API_KEY: z.string().default(""),
  ANTHROPIC_API_KEY: z.string().default(""),
  HUGGINGFACE_API_KEY: z.string().default(""),
  GEMINI_API_KEY: z.string().default(""),

  /**
   * Optional JSON object overriding / extending the built-in model pricing
   * table used for cost tracking, e.g.
   * `{"gpt-6.2-sol":{"input":2,"cachedInput":0.1,"output":10}}` (USD per 1M tokens).
   * Merged on top of the defaults in `config/pricing.ts`.
   */
  MODEL_PRICING_JSON: z.string().optional(),

  PYTHON_BIN: z.string().default("python3"),
  PYTHON_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /**
   * Wall-clock cap for the numerical sub-agent's heavy runs (e.g. compiled C++
   * search / combinatorics driven via subprocess). Larger than
   * PYTHON_TIMEOUT_MS so genuinely expensive computations have room to finish.
   */
  PYTHON_HEAVY_TIMEOUT_MS: z.coerce.number().int().positive().default(240_000),
  PYTHON_MAX_TIMEOUTS: z.coerce.number().int().positive().default(3),
  PYTHON_MAX_ARTIFACT_BYTES: z.coerce.number().int().positive().default(2_097_152),
  /** Address-space / data-segment cap for sandboxed Python (bytes). Default 2 GiB. */
  PYTHON_MAX_MEMORY_BYTES: z.coerce.number().int().positive().default(2_147_483_648),
  /**
   * CPU-time cap for sandboxed Python (seconds). 0 disables the rlimit and
   * relies solely on the wall-clock timeout. Default derives from
   * PYTHON_TIMEOUT_MS at startup when left unset (see below).
   */
  PYTHON_MAX_CPU_SECONDS: z.coerce.number().int().nonnegative().optional(),
  /** Hard cap on captured stdout+stderr bytes before the run is killed. Default 8 MiB. */
  PYTHON_MAX_OUTPUT_BYTES: z.coerce.number().int().positive().default(8_388_608),

  AGENT_MAX_TURNS: z.coerce.number().int().positive().default(40),
  SUB_AGENT_MAX_TURNS: z.coerce.number().int().positive().default(12),

  // --- File storage ------------------------------------------------------------
  // Where the bytes of files go: the attached documents, and the files
  // computations produce. MongoDB holds their records only.

  /**
   * The directory of this machine in which the files are kept. Relative to
   * `backend/`.
   */
  FILE_STORAGE_DIR: z.string().default("data/files"),

  // --- Attached documents ------------------------------------------------------
  // Documents are kept on this machine: neither their size nor their number
  // is limited. The settings below bound what a model is given of them.

  /** Most characters of a document one `read_document` call returns to a model. */
  DOCUMENT_READ_MAX_CHARS: z.coerce.number().int().positive().default(40_000),
  /**
   * Most model calls of the Document Reader in one lookup: all but the last
   * are rounds of searches and reads, the last is its report. Its own
   * setting, not `SUB_AGENT_MAX_TURNS`: a lookup in a long document is many
   * small steps of a few seconds each.
   */
  DOCUMENT_READER_MAX_TURNS: z.coerce.number().int().min(2).default(30),
  /**
   * Most characters the Document Reader's tools return in one lookup (about
   * four characters to a token); past it, it is told to report. Keeps a
   * lookup within the context window of the model, and its cost bounded.
   */
  DOCUMENT_READER_MAX_CHARS: z.coerce.number().int().positive().default(400_000),

  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  CORS_ORIGIN: z.string().default("*"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
});

export type Env = z.infer<typeof EnvSchema>;

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
    .join("\n");
  // eslint-disable-next-line no-console
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

export const env: Env = parsed.data;

if (
  !env.OPENAI_API_KEY &&
  !env.ANTHROPIC_API_KEY &&
  !env.HUGGINGFACE_API_KEY &&
  !env.GEMINI_API_KEY
) {
  // eslint-disable-next-line no-console
  console.error(
    "At least one of OPENAI_API_KEY, ANTHROPIC_API_KEY, HUGGINGFACE_API_KEY, or GEMINI_API_KEY " +
      "must be set (the provider used for each agent stage is selected in agents/llmClient.ts).",
  );
  process.exit(1);
}
