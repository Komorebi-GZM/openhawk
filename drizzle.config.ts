import { defineConfig } from "drizzle-kit";

const url = process.env["POSTGRES_DATABASE_URL"]?.replace(
  /(?<=[?&])sslrootcert=system(?:&|$)/u,
  "",
);

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/tables/pg/*.ts",
  out: "./drizzle/pg",
  ...(url === undefined || url === "" ? {} : { dbCredentials: { url } }),
});
