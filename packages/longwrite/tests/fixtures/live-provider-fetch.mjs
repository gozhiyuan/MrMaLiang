// Deterministic network boundary for the live-shaped paper acceptance test.
// Loaded with NODE_OPTIONS=--import=... before public `maliang` commands run.
// It emulates five independent literature providers and full-text landing
// pages; no request is allowed to escape to the network.

const count = 32;
const body = (provider, number) =>
  `Fixture evidence ${provider} ${number} reports a reproducible comparison of memory architecture choices for planning agents. ` +
  `The study evaluates retrieval, persistence, and limitations under a bounded protocol with explicit controls.`;

// Full-text ingestion intentionally rejects short landing-page shells.  Keep
// this fixture above that production floor, with distinct paragraphs so the
// downstream extractor has real local prose from which to copy an excerpt.
const fulltext = (url) => Array.from({ length: 20 }, (_, index) =>
  `${body("fulltext", url)} Paragraph ${index + 1} records a distinct bounded observation for the evidence fixture.`,
).join("\n\n");

const openAlex = { results: Array.from({ length: count }, (_, offset) => {
  const number = offset + 1;
  return {
    id: `W${10000 + number}`,
    doi: `https://doi.org/10.9999/openalex.${number}`,
    display_name: `Fixture OpenAlex ${number}`,
    publication_year: number % 4 === 0 ? 2023 : 2025,
    primary_location: {
      landing_page_url: `https://fixture.paper/openalex/${number}`,
      pdf_url: `https://fixture.paper/openalex/${number}.pdf`,
    },
    open_access: { oa_url: `https://fixture.paper/openalex/${number}.pdf` },
    authorships: [{ author: { display_name: `OpenAlex Author ${number}` } }],
    primary_topic: { display_name: "memory architecture" },
    topics: [{ display_name: "planning agents" }],
    cited_by_count: 100 - number,
    abstract_inverted_index: Object.fromEntries(body("openalex", number).split(" ").map((word, index) => [word, [index]])),
    primary_location_source: { display_name: "Fixture Journal" },
  };
}) };

const semanticScholar = { data: Array.from({ length: count }, (_, offset) => {
  const number = offset + 1;
  return {
    paperId: `semantic-${number}`,
    title: `Fixture Semantic ${number}`,
    abstract: body("semantic", number),
    year: number % 4 === 0 ? 2023 : 2025,
    venue: "Fixture Conference",
    url: `https://fixture.paper/semantic/${number}`,
    authors: [{ name: `Semantic Author ${number}` }],
    externalIds: { DOI: `10.9999/semantic.${number}` },
    citationCount: 80 - number,
    openAccessPdf: { url: `https://fixture.paper/semantic/${number}.pdf` },
  };
}) };

const crossref = { message: { items: Array.from({ length: count }, (_, offset) => {
  const number = offset + 1;
  return {
    // Keep the provider record identity inside the first 16 normalized DOI
    // characters (the Crossref provider uses that prefix in its stable source
    // id). A trailing ordinal is intentionally insufficient and produces a
    // shared source-ID suffix that the prose-redundancy evaluator sees across
    // otherwise distinct citation markers.
    DOI: `10.9999/x${number}-crossref`,
    title: [`Fixture Crossref ${number}`],
    abstract: body("crossref", number),
    author: [{ given: "Crossref", family: `Author ${number}` }],
    issued: { "date-parts": [[number % 4 === 0 ? 2023 : 2025]] },
    "container-title": ["Fixture Journal"],
    type: "journal-article",
    URL: `https://fixture.paper/crossref/${number}`,
    "is-referenced-by-count": 60 - number,
    resource: { primary: { URL: `https://fixture.paper/crossref/${number}.pdf` } },
  };
}) } };

const dblp = { result: { hits: { hit: Array.from({ length: count }, (_, offset) => {
  const number = offset + 1;
  return { info: {
    key: `conf/fixture/${number}`,
    title: `Fixture DBLP ${number}`,
    authors: { author: [{ text: `DBLP Author ${number}` }] },
    year: String(number % 4 === 0 ? 2023 : 2025),
    venue: "Fixture Conference",
    type: "Conference and Workshop Papers",
    doi: `10.9999/dblp.${number}`,
    ee: `https://fixture.paper/dblp/${number}`,
  } };
}) } } };

const arxiv = `<?xml version="1.0" encoding="UTF-8"?><feed>${Array.from({ length: count }, (_, offset) => {
  const number = offset + 1;
  return `<entry><id>https://arxiv.org/abs/2601.${String(number).padStart(5, "0")}v1</id><title>Fixture Arxiv ${number}</title><summary>${body("arxiv", number)}</summary><published>${number % 4 === 0 ? "2023" : "2025"}-01-02T00:00:00Z</published><author><name>Arxiv Author ${number}</name></author><category term="cs.AI"/></entry>`;
}).join("")}</feed>`;

globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.includes("export.arxiv.org/api/query")) return new Response(arxiv, { status: 200, headers: { "content-type": "application/atom+xml" } });
  if (url.includes("api.semanticscholar.org/graph/v1/paper/search")) return Response.json(semanticScholar);
  if (url.includes("api.openalex.org/works")) return Response.json(openAlex);
  if (url.includes("api.crossref.org/works")) return Response.json(crossref);
  if (url.includes("dblp.org/search/publ/api")) return Response.json(dblp);
  if (url.startsWith("https://fixture.paper/") || url.startsWith("https://arxiv.org/")) return new Response(fulltext(url), { status: 200, headers: { "content-type": "text/plain" } });
  throw new Error(`live-shaped fixture rejected unexpected network request: ${url}`);
};
