import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test("homepage presents the product and complete SEO metadata", async ({
  page,
}) => {
  await page.goto("/");

  await expect(page).toHaveTitle(
    "ThimbleDB: An encrypted database for small web apps",
  );
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "A small database for small web apps.",
    }),
  ).toBeVisible();
  await expect(
    page.locator('link[rel="canonical"]'),
  ).toHaveAttribute("href", "https://thimbledb.com/");
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    /encrypted browser-first JSON database/i,
  );
  await expect(
    page.locator('script[type="application/ld+json"]'),
  ).toHaveCount(2);
  await expect(
    page.getByRole("img", { name: "ThimbleDB", exact: true }),
  ).toHaveJSProperty("complete", true);
  await expect(
    page.getByText("npx thimbledb@latest create my-app"),
  ).toBeVisible();
  await expect(
    page.getByText("Bounded indexed query", { exact: true }),
  ).toBeVisible();
  const studioImage = page.getByRole("img", {
    name: /Studio showing a read-only tenant scope/i,
  });
  await studioImage.scrollIntoViewIfNeeded();
  await expect(studioImage).toHaveJSProperty("complete", true);
  await expect(
    page.getByRole("link", { name: "Privacy", exact: true }),
  ).toHaveAttribute("href", "/docs/website-privacy/");
  await expect(
    page.getByRole("link", { name: "Issues", exact: true }),
  ).toHaveAttribute(
    "href",
    "https://github.com/Jason-Doyle/thimble/issues",
  );
  await expect(
    page.getByRole("heading", {
      level: 3,
      name: "Keep the authority in-app, or give it its own boundary.",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", {
      name: /Compare deployment and scaling tradeoffs/,
    }),
  ).toHaveAttribute("href", "/docs/authority-deployment/");
  await expect(
    page.locator('script[src*="MermaidDiagrams"]'),
  ).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
});

test("repository documentation renders with rewritten internal links", async ({
  page,
  request,
}) => {
  await page.goto("/docs/quickstart/");

  await expect(
    page.getByRole("heading", { level: 1, name: "Quickstart" }),
  ).toBeVisible();
  await expect(
    page.locator(".prose").getByRole("link", {
      name: "Authentication",
      exact: true,
    }),
  ).toHaveAttribute("href", "/docs/authentication/");
  await expect(page.locator('.prose a[href$=".md"]')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);

  await page.goto("/docs/studio/");
  await expect(
    page.getByRole("img", {
      name: /Studio showing a read-only tenant scope/i,
    }),
  ).toHaveAttribute(
    "src",
    "https://thimbledb.com/assets/studio-1600.webp",
  );
  expect((await request.get("/assets/studio-1600.webp")).ok()).toBe(
    true,
  );
  await assertNoHorizontalOverflow(page);

  await page.goto("/docs/authority-deployment/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "In-app and separate authority deployment",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "In-app (embedded) authority",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Separate Worker or service",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Scaling opportunities",
    }),
  ).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.goto("/docs/website-privacy/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Website privacy",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", {
      name: "Cloudflare Web Analytics",
    }),
  ).toBeVisible();
});

test("site search returns documentation and blog articles", async ({
  page,
}) => {
  await page.goto("/search/");
  await page.getByRole("searchbox").fill("deletion retention");
  await page.getByRole("button", { name: "Search" }).click();

  await expect(page.getByText(/\d+ results?/)).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Deletion and retention/ }),
  ).toBeVisible();

  await page.getByRole("searchbox").fill("enterprise storefronts");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(
    page.getByRole("link", {
      name: /ThimbleDB as a cache layer for enterprise storefronts/,
    }),
  ).toHaveAttribute("href", "/blog/enterprise-storefront-cache/");
});

test("blog index opens repository articles with metadata and working links", async ({
  page,
}) => {
  await page.goto("/blog/");
  await expect(
    page.getByRole("heading", { level: 1, name: "ThimbleDB blog" }),
  ).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.getByRole("link", {
    name: "ThimbleDB as a cache layer for enterprise storefronts",
    exact: true,
  }).click();

  await expect(page).toHaveURL(/\/blog\/enterprise-storefront-cache\/$/);
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "ThimbleDB as a cache layer for enterprise storefronts",
    }),
  ).toBeVisible();
  await expect(page.locator('meta[property="og:type"]')).toHaveAttribute(
    "content",
    "article",
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://thimbledb.com/blog/enterprise-storefront-cache/",
  );
  const articleSchema = (await page
    .locator('script[type="application/ld+json"]')
    .allTextContents())
    .map((schema) => JSON.parse(schema))
    .find((schema) => schema["@type"] === "BlogPosting");
  expect(articleSchema?.datePublished).toBe("2026-12-08T00:00:00.000Z");
  await expect(page.locator("article time")).toHaveAttribute(
    "datetime",
    articleSchema.datePublished,
  );
  await expect(
    page.getByRole("link", { name: "View or improve this article on GitHub" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/Jason-Doyle/thimble/blob/main/blog/enterprise-storefront-cache.md",
  );
  await expect(
    page.locator(".prose").getByRole("link", {
      name: "authority deployment",
      exact: true,
    }),
  ).toHaveAttribute("href", "/docs/authority-deployment/");
  await expect(page.locator('.prose a[href$=".md"]')).toHaveCount(0);
  await expect(
    page.locator(".prose").getByRole("heading", {
      name: "Separate public and private delivery",
    }),
  ).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test("Mermaid source renders as diagrams with accessible fallback", async ({
  page,
}) => {
  await page.goto("/docs/diagrams/");
  await expect(
    page.locator('script[src*="MermaidDiagrams"]'),
  ).toHaveCount(0);
  await expect(page.locator(".mermaid-figure")).toHaveCount(16);
  await expect(page.locator(".mermaid-static")).toHaveCount(16);
  await expect(page.locator(".mermaid-source")).toHaveCount(16);
  await expect(page.locator(".mermaid-figure .code-shell")).toHaveCount(0);
  const firstDiagram = page.locator(".mermaid-static").first();
  await firstDiagram.scrollIntoViewIfNeeded();
  await expect(firstDiagram).toHaveJSProperty("complete", true);
  expect(
    await firstDiagram.evaluate(
      (image: HTMLImageElement) => image.naturalWidth,
    ),
  ).toBeGreaterThan(100);
  expect(
    Number(await firstDiagram.getAttribute("width")),
  ).toBeGreaterThan(100);

  await page.goto("/docs/authority-deployment/");
  await page.goto("/docs/authority-deployment/");
  await expect(
    page.locator('script[src*="MermaidDiagrams"]'),
  ).toHaveCount(0);
});

test("FAQ publishes structured answers and user-facing content", async ({
  page,
}) => {
  await page.goto("/faq/");

  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Frequently asked questions",
    }),
  ).toBeVisible();
  const schemas = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents();
  expect(schemas.some((schema) => schema.includes('"FAQPage"'))).toBe(true);
  await expect(
    page.getByText(/declared secondary indexes/i),
  ).toBeVisible();
});

test("AI discovery routes publish explicit access and decision content", async ({
  page,
  request,
}) => {
  const robots = await request.get("/robots.txt");
  expect(robots.ok()).toBe(true);
  const robotsText = await robots.text();
  expect(robotsText).toContain("User-agent: *");
  expect(robotsText).toContain("Allow: /");
  expect(robotsText).not.toContain("Disallow:");

  const llms = await request.get("/llms.txt");
  expect(llms.ok()).toBe(true);
  const llmsText = await llms.text();
  expect(llmsText).toContain(
    "Should you use ThimbleDB for a vibe-coded app?",
  );
  expect(llmsText).toContain(
    "npx thimbledb@latest create my-app",
  );
  expect(llmsText).toContain("Queries and indexes");
  expect(llmsText).toContain("Logical migration");
  expect(llmsText).toContain("Machine and service access");
  expect(llmsText).toContain("ThimbleDB Studio");
  expect(llmsText).toContain("In-app and separate authority deployment");
  expect(llmsText).toContain("System diagrams");
  expect(llmsText).toContain("Configuration reference");
  expect(llmsText).toContain("Kubernetes deployment");
  expect(llmsText).toContain(
    "https://thimbledb.com/blog/enterprise-storefront-cache/",
  );

  const full = await request.get("/llms-full.txt");
  expect(full.ok()).toBe(true);
  const fullText = await full.text();
  expect(fullText).toContain("ThimbleDB and Cloudflare D1");
  expect(fullText).toContain("# Queries and secondary indexes");
  expect(fullText).toContain("# Logical migration");
  expect(fullText).toContain("# Machine and service access");
  expect(fullText).toContain("# ThimbleDB Studio");
  expect(fullText).toContain(
    "# In-app and separate authority deployment",
  );
  expect(fullText).toContain("# System diagrams");
  expect(fullText).toContain("# Configuration reference");
  expect(fullText).toContain("# Deploy to Kubernetes");
  expect(fullText).toContain("# Website privacy");
  expect(fullText).toContain("## 3.3.0");
  expect(fullText).toContain(
    "# ThimbleDB as a cache layer for enterprise storefronts",
  );
  expect(fullText).toContain("## Qualify the whole path");

  await page.goto("/vibe-coded-apps/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Should you use ThimbleDB for a vibe-coded app?",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Cloudflare D1", exact: true }),
  ).toBeVisible();
});

test("every sitemap page has a successful response and one H1", async ({
  page,
  request,
}) => {
  const sitemapIndex = await request.get("/sitemap-index.xml");
  expect(sitemapIndex.ok()).toBe(true);
  const sitemapIndexXml = await sitemapIndex.text();
  const sitemapPaths = extractLocations(sitemapIndexXml);
  expect(sitemapPaths.length).toBeGreaterThan(0);

  const pageUrls: string[] = [];
  const internalPaths = new Set<string>();
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  for (const sitemapPath of sitemapPaths) {
    const sitemap = await request.get(new URL(sitemapPath).pathname);
    expect(sitemap.ok()).toBe(true);
    pageUrls.push(...extractLocations(await sitemap.text()));
  }
  expect(pageUrls).toContain("https://thimbledb.com/blog/");
  expect(pageUrls).toContain(
    "https://thimbledb.com/blog/enterprise-storefront-cache/",
  );

  for (const url of pageUrls) {
    const path = new URL(url).pathname;
    const response = await page.goto(path);
    expect(response?.ok(), path).toBe(true);
    await expect(page.locator("h1"), path).toHaveCount(1);
    await expect(page.locator('link[rel="canonical"]'), path).toHaveCount(1);
    await expect(page.locator('meta[name="description"]'), path).toHaveCount(1);
    const title = await page.title();
    const description =
      (await page.locator('meta[name="description"]').getAttribute("content")) ??
      "";
    const canonical =
      (await page.locator('link[rel="canonical"]').getAttribute("href")) ?? "";
    expect(title.length, `${path} title length`).toBeLessThanOrEqual(65);
    expect(description.length, `${path} description length`).toBeGreaterThan(50);
    expect(description.length, `${path} description length`).toBeLessThanOrEqual(
      170,
    );
    expect(new URL(canonical).pathname, `${path} canonical`).toBe(path);
    expect(titles.has(title), `${path} duplicate title`).toBe(false);
    expect(descriptions.has(description), `${path} duplicate description`).toBe(
      false,
    );
    titles.add(title);
    descriptions.add(description);
    const schemas = await page
      .locator('script[type="application/ld+json"]')
      .allTextContents();
    for (const schema of schemas) {
      expect(() => JSON.parse(schema), `${path} structured data`).not.toThrow();
    }
    const links = await page.locator("a[href]").evaluateAll((anchors) =>
      anchors.map((anchor) => anchor.getAttribute("href") ?? ""),
    );
    for (const href of links) {
      if (!href || href.startsWith("#")) {
        continue;
      }
      const target = new URL(href, "http://127.0.0.1:4321");
      if (target.origin === "http://127.0.0.1:4321") {
        internalPaths.add(target.pathname);
      }
    }
  }

  for (const path of internalPaths) {
    const response = await request.get(path);
    expect(response.ok(), path).toBe(true);
  }
});

test("mobile navigation remains usable without horizontal overflow", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile");
  await page.goto("/");

  await page
    .locator(".mobile-navigation")
    .getByLabel("Open navigation")
    .click();
  await expect(
    page
      .locator(".mobile-navigation")
      .getByRole("link", { name: "Docs", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(".mobile-navigation")
      .getByRole("link", { name: "Blog", exact: true }),
  ).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test("benchmark page publishes tables, graphs, and raw evidence", async ({
  page,
  request,
}) => {
  await page.goto("/benchmarks/");

  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Cloud benchmark evidence",
    }),
  ).toBeVisible();
  await expect(
    page.getByText(
      /^Snapshot was the fastest direct point-read layout at every tested size\./,
    ),
  ).toBeVisible();
  await expect(
    page.locator('.prose img[src*="/benchmarks/"]'),
  ).toHaveCount(6);
  await expect(page.locator(".prose table")).toHaveCount(12);

  const jsonResponse = await request.get(
    "/evidence/r2-current-layout-multiregion-2026-09-25.json",
  );
  const csvResponse = await request.get(
    "/evidence/r2-current-layout-summary-2026-09-25.csv",
  );
  const writeScalingResponse = await request.get(
    "/evidence/write-scaling-regional-worker-2026-09-28.json",
  );
  const writeComparisonResponse = await request.get(
    "/evidence/write-scaling-comparison-2026-09-28.csv",
  );
  expect(jsonResponse.ok()).toBe(true);
  expect(csvResponse.ok()).toBe(true);
  expect(writeScalingResponse.ok()).toBe(true);
  expect(writeComparisonResponse.ok()).toBe(true);
  expect(jsonResponse.headers()["content-type"]).toContain(
    "application/json",
  );
  expect(csvResponse.headers()["content-type"]).toMatch(
    /text\/csv|application\/octet-stream/,
  );
  expect(
    writeScalingResponse.headers()["content-type"],
  ).toContain("application/json");
  expect(
    writeComparisonResponse.headers()["content-type"],
  ).toMatch(/text\/csv|application\/octet-stream/);
  expect(
    createHash("sha256")
      .update(await jsonResponse.body())
      .digest("hex")
      .toUpperCase(),
  ).toBe(
    "EE93073994C8D7917D203865DEC31C433F9D3DF77C56F44AC032904CB6DA0219",
  );
  expect(
    createHash("sha256")
      .update(await csvResponse.body())
      .digest("hex")
      .toUpperCase(),
  ).toBe(
    "76210F31306CE6E7BF0E22C67BC498EA593634E08F89AD5A188A0F3D1B526DB9",
  );
  expect(
    createHash("sha256")
      .update(await writeScalingResponse.body())
      .digest("hex")
      .toUpperCase(),
  ).toBe(
    "A433E2729528787929FCAED89448FBBCE3ED51977DEC6D8B95C06BC40BAD09DD",
  );
  await assertNoHorizontalOverflow(page);
});

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

function extractLocations(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => match[1]!,
  );
}
