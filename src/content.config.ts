import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const optionalString = z.preprocess(
  (value) => (value === null || value === '' ? undefined : value),
  z.string().optional(),
);

const stringList = z.preprocess(
  (value) => (value === null || value === undefined ? [] : value),
  z.array(z.string()),
);

const posts = defineCollection({
  loader: glob({
    pattern: '**/*.{md,mdx}',
    base: './src/content/posts',
    generateId: ({ entry }) => entry.replace(/\.mdx?$/u, ''),
  }),
  schema: z.object({
    title: z.string(),
    slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    publishedAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u),
    summary: optionalString,
    tags: stringList.refine(
      (tags) => !(tags.includes('人生') && tags.includes('代码人生')),
      '「人生」与「代码人生」不能同时使用。',
    ),
    category: z.string(),
    hero: optionalString,
    heroNight: optionalString,
    heroLayout: z.enum(['default', 'wide', 'illustration']).default('default'),
    toc: z.boolean().default(false),
    recommended: z.boolean().default(false),
    math: z.boolean().default(false),
    draft: z.boolean().default(false),
    lang: z.enum(['zh-CN', 'en']).default('zh-CN'),
    translationKey: optionalString,
  }),
});

const pages = defineCollection({
  loader: glob({
    pattern: '*.md',
    base: './src/content/pages',
  }),
  schema: z.object({
    title: z.string(),
    description: optionalString,
    hero: optionalString,
  }),
});

export const collections = { pages, posts };
