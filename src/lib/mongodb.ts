import { MongoClient, type Db } from "mongodb";

// Singleton MongoClient for Next.js dev/server environments. In development,
// Next.js hot-reloads modules, which would otherwise open a new connection on
// every edit — so the client promise is cached on `globalThis` and reused.
// In production, a module-scoped singleton is enough since the module is
// only evaluated once per server instance.

// Historical default, preserved for local development: if MONGODB_DB_NAME
// isn't set and we're not running as a deployed Vercel Production/Preview
// build, database selection behaves exactly as it always has.
const LOCAL_DEFAULT_DB_NAME = "drdesta";

// Database selection is environment-driven (MONGODB_DB_NAME), never derived
// from whatever database name happens to appear in the MONGODB_URI
// connection string's own path.
//
// On a deployed Vercel environment (VERCEL_ENV is "production" or
// "preview"), MONGODB_DB_NAME must be set, and must be exactly the
// database that environment is allowed to use — missing or wrong values
// fail loudly here, before any MongoDB connection is attempted, rather
// than silently resolving to the wrong database. Production and Preview
// are both required to use "drdesta" by design (Preview is not isolated
// into a separate database from Production) — the guard still exists so
// that a missing or mistyped MONGODB_DB_NAME in either environment fails
// closed instead of silently connecting.
function resolveDbName(): string {
  const vercelEnv = process.env.VERCEL_ENV;
  const configured = process.env.MONGODB_DB_NAME;

  if (vercelEnv === "production") {
    if (configured !== "drdesta") {
      throw new Error(
        `MONGODB_DB_NAME must be set to "drdesta" when VERCEL_ENV is "production" ` +
          `(currently ${configured ? `"${configured}"` : "not set"}). Refusing to connect — ` +
          `this guard exists to stop Production from ever resolving to the wrong database.`
      );
    }
    return configured;
  }

  if (vercelEnv === "preview") {
    if (configured !== "drdesta") {
      throw new Error(
        `MONGODB_DB_NAME must be set to "drdesta" when VERCEL_ENV is "preview" ` +
          `(currently ${configured ? `"${configured}"` : "not set"}). Refusing to connect — ` +
          `this guard exists to stop Preview from silently resolving to the wrong database.`
      );
    }
    return configured;
  }

  // Not a deployed Vercel Production/Preview build (local development, a
  // local "vercel dev" run, or any other environment): preserve existing
  // behavior — default to the historical database name unless an explicit
  // local override is configured.
  return configured || LOCAL_DEFAULT_DB_NAME;
}

// Resolved and validated before any connection is opened below — a failed
// guard throws here, at module load, so a MongoDB connection is never even
// attempted with a wrong or missing database name.
const DB_NAME = resolveDbName();

function getUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is not set. Add it to .env.local.");
  }
  return uri;
}

declare global {
  var _mongoClientPromise: Promise<MongoClient> | undefined;
}

function createClientPromise(): Promise<MongoClient> {
  const client = new MongoClient(getUri());
  return client.connect();
}

let clientPromise: Promise<MongoClient>;

if (process.env.NODE_ENV === "development") {
  if (!global._mongoClientPromise) {
    global._mongoClientPromise = createClientPromise();
  }
  clientPromise = global._mongoClientPromise;
} else {
  clientPromise = createClientPromise();
}

export default clientPromise;

export async function getDb(): Promise<Db> {
  const client = await clientPromise;
  return client.db(DB_NAME);
}
