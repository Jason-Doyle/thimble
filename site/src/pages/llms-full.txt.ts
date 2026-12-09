import { getCollection } from "astro:content";
import { docs } from "../data/docs";
import { blogRoute, docRoute } from "../lib/routes.js";
import { site } from "../data/site";

export const prerender = true;

const includedIds = docs.map((doc) => doc.id);

export async function GET() {
  const [documentation, project, blog] = await Promise.all([
    getCollection("docs"),
    getCollection("project"),
    getCollection("blog"),
  ]);
  const entries = [...documentation, ...project];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const sections = includedIds.flatMap((id) => {
    const entry = byId.get(id);
    if (!entry?.body) {
      return [];
    }
    return [
      `\n\n---\n\nSource: ${site.url}${docRoute(id)}\n\n${entry.body.trim()}`,
    ];
  });
  const articles = blog.map(
    (entry) =>
      `\n\n---\n\nSource: ${site.url}${blogRoute(entry.id)}\n\n` +
      `Published: ${entry.data.publishedAt.toISOString().slice(0, 10)}\n\n` +
      (entry.body ?? "").trim(),
  );

  return new Response(
    `# ThimbleDB documentation and articles\n\n` +
      `Canonical site: ${site.url}\n` +
      `Repository: ${site.repository}\n` +
      `Package version: ${site.version}\n` +
      sections.join("") +
      `\n\n# Blog articles\n\n` +
      `Articles include architecture proposals. Their qualification requirements ` +
      `are part of the guidance, not production capacity guarantees.\n` +
      articles.join(""),
    {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    },
  );
}
