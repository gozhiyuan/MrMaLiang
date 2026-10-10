import fs from "node:fs/promises";

const html = `<html><body>${"<p>Scientific source content describing methods and empirical evaluation.</p>".repeat(100)}</body></html>`;
globalThis.fetch = async input => {
  const url = String(input);
  const source = url.includes("2601.00001") ? "alpha" : url.includes("2601.00002") ? "beta" : null;
  if (!source) throw new Error(`Unexpected fixture provider request: ${url}`);
  await fs.appendFile(process.env.FULLTEXT_FIXTURE_LOG, `${source}\n`);
  if (source === "beta" && process.env.FULLTEXT_FIXTURE_PAUSE === "yes") {
    await fs.writeFile(process.env.FULLTEXT_FIXTURE_READY, "beta dispatched");
    await new Promise(resolve => setTimeout(resolve, 60_000));
  }
  return new Response(html);
};
