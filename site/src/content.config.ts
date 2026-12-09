import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { glob } from "astro/loaders";

const docs = defineCollection({
  loader: glob({
    pattern: [
      "**/*.md",
      "!README.md",
      // Contributor release operations are public repository documentation,
      // but not application-user documentation for the product website.
      "!NPM-PUBLISHING.md",
    ],
    base: new URL("../../docs", import.meta.url),
    generateId: ({ entry }) =>
      entry.replace(/\.md$/i, "").toLowerCase(),
  }),
});

const project = defineCollection({
  loader: glob({
    pattern: "CHANGELOG.md",
    base: new URL("../..", import.meta.url),
    generateId: () => "changelog",
  }),
});

const blog = defineCollection({
  loader: glob({
    pattern: "**/*.md",
    base: new URL("../../blog", import.meta.url),
    generateId: ({ entry }) =>
      entry.replace(/\.md$/i, "").toLowerCase(),
  }),
  schema: z.object({
    title: z.string().min(1).max(65),
    description: z.string().min(50).max(170),
    publishedAt: z.coerce.date(),
  }),
});

export const collections = { docs, project, blog };
