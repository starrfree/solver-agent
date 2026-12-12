/**
 * Imported first by the tests of attached documents, before anything that
 * reads the environment.
 *
 * The placeholders let the tests run on a machine with no `.env`; nothing
 * connects to this database or uses this key. What one read returns to a
 * model is set low, so that the tests reach it with small files. It is
 * assigned, not defaulted: the tests assert on this exact value.
 */
process.env.MONGODB_URI ??= "mongodb://127.0.0.1:9/unused-by-tests";
process.env.MONGODB_DB ??= "solver-agent-tests";
process.env.OPENAI_API_KEY ??= "unused-by-tests";
process.env.LOG_LEVEL = "silent";

process.env.DOCUMENT_READ_MAX_CHARS = "9000";
