import type { Core } from '@strapi/strapi';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';

const WORDPRESS_URL = 'https://visitayodhyarammandir.com';

const SITE_CATEGORIES = [
  { name: 'Darshan', slug: 'darshan' },
  { name: 'Details', slug: 'details' },
  { name: 'Itinerary', slug: 'itinerary' },
  { name: 'Stay', slug: 'stay' },
  { name: 'Story', slug: 'story' },
  { name: 'Things to do', slug: 'things-to-do' },
];

const PUBLIC_ACTIONS = [
  'api::blog.blog.find',
  'api::blog.blog.findOne',
  'api::category.category.find',
  'api::category.category.findOne',
  'api::global.global.find',
];

function stripHtml(html: string) {
  return html.replace(/<[^>]*>/g, '').trim();
}

type WpCategory = { slug: string; name: string };
type WpPost = {
  slug: string;
  title: { rendered: string };
  excerpt: { rendered: string };
  content: { rendered: string };
  categories: number[];
  _embedded?: Record<string, Array<{ source_url?: string }>>;
  yoast_head_json?: { description?: string; author?: string };
};

async function wpFetch<T>(path: string): Promise<T> {
  const res = await fetch(`${WORDPRESS_URL}/wp-json/wp/v2${path}`);
  if (!res.ok) {
    throw new Error(`WordPress API error ${res.status} for ${path}`);
  }
  return res.json() as Promise<T>;
}

async function uploadImageFromUrl(strapi: Core.Strapi, imageUrl: string, fileName: string) {
  try {
    const imageRes = await fetch(imageUrl);
    if (!imageRes.ok) {
      return null;
    }

    const buffer = Buffer.from(await imageRes.arrayBuffer());
    const ext = fileName.split('.').pop()?.toLowerCase() || 'jpg';
    const mime =
      ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';

    const uploaded = await strapi.plugin('upload').service('upload').upload({
      data: { fileInfo: { name: fileName, alternativeText: fileName } },
      files: {
        name: fileName,
        type: mime,
        size: buffer.length,
        buffer,
      },
    });

    return uploaded?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

async function seedCategories(strapi: Core.Strapi) {
  for (const category of SITE_CATEGORIES) {
    const existing = await strapi.documents('api::category.category').findFirst({
      filters: { slug: category.slug },
    });

    if (!existing) {
      await strapi.documents('api::category.category').create({
        data: category,
      });
    }
  }
}

async function seedSiteSettings(strapi: Core.Strapi) {
  const existing = await strapi.documents('api::global.global').findFirst();

  if (!existing) {
    await strapi.documents('api::global.global').create({
      data: {
        siteName: 'Visit Ayodhya Ram Mandir',
        tagline: 'JAI SHREE RAM',
        siteUrl: 'https://visitayodhyarammandir.com',
        siteDescription:
          'Find all the information about Ayodhya Ram Lala Mandir. Ram Janbhoomi details like Other Things to do in Ayodhya, Places to See in Ayodhya, Dharamsalas and stays in ayodhya and many more such details.',
        googleSiteVerification: 'ljAvn_iopPh1uZGmrWlrUFsxuCuPoysUYWTZpN7CzUw',
      },
    });
  }
}

async function enablePublicPermissions(strapi: Core.Strapi) {
  const publicRole = await strapi.db.query('plugin::users-permissions.role').findOne({
    where: { type: 'public' },
  });

  if (!publicRole) {
    return;
  }

  for (const action of PUBLIC_ACTIONS) {
    const existing = await strapi.db.query('plugin::users-permissions.permission').findOne({
      where: { action, role: publicRole.id },
    });

    if (!existing) {
      await strapi.db.query('plugin::users-permissions.permission').create({
        data: { action, role: publicRole.id },
      });
    }
  }
}

async function importWordPressPosts(strapi: Core.Strapi) {
  const existingBlogs = await strapi.documents('api::blog.blog').findMany({
    limit: 100,
  });

  if (existingBlogs.length >= 23) {
    return;
  }

  console.log('Importing blog posts from visitayodhyarammandir.com...');

  const strapiCategories = await strapi.documents('api::category.category').findMany({
    limit: 100,
  });
  const categoryBySlug = Object.fromEntries(
    strapiCategories.map((cat) => [cat.slug as string, cat.documentId as string])
  );

  const posts: WpPost[] = [];
  let page = 1;

  while (true) {
    const batch = await wpFetch<WpPost[]>(`/posts?per_page=100&page=${page}&_embed=1`);
    if (!batch.length) {
      break;
    }
    posts.push(...batch);
    if (batch.length < 100) {
      break;
    }
    page += 1;
  }

  const featuredSlugs = new Set(posts.slice(0, 5).map((post) => post.slug));

  for (const post of posts) {
    const existing = await strapi.documents('api::blog.blog').findFirst({
      filters: { slug: post.slug },
    });

    if (existing) {
      continue;
    }

    const categoryIds = await Promise.all(
      (post.categories || []).map(async (wpCatId) => {
        const wpCat = await wpFetch<WpCategory>(`/categories/${wpCatId}`);
        return categoryBySlug[wpCat.slug];
      })
    );

    let featuredImageId = null;
    const sourceUrl = post._embedded?.['wp:featuredmedia']?.[0]?.source_url;

    if (sourceUrl) {
      const fileName = sourceUrl.split('/').pop() || `${post.slug}.jpg`;
      featuredImageId = await uploadImageFromUrl(strapi, sourceUrl, fileName);
    }

    const title = stripHtml(post.title.rendered);
    const excerpt = stripHtml(post.excerpt?.rendered || '');
    const yoast = post.yoast_head_json;

    await strapi.documents('api::blog.blog').create({
      data: {
        title,
        slug: post.slug,
        excerpt,
        contentHtml: post.content?.rendered || '',
        seoDescription: yoast?.description || excerpt.slice(0, 160),
        authorName: yoast?.author || 'Kirti',
        isFeatured: featuredSlugs.has(post.slug),
        categories: categoryIds.filter(Boolean),
        ...(featuredImageId ? { featuredImage: featuredImageId } : {}),
      },
      status: 'published',
    });

    console.log(`Imported: ${post.slug}`);
  }

  console.log(`Imported ${posts.length} blog posts.`);
}

async function seedLogo(strapi: Core.Strapi) {
  const global = await strapi.documents('api::global.global').findFirst({
    populate: ['logo'],
  });

  if (!global || (global as { logo?: unknown }).logo) {
    return;
  }

  const logoId = await uploadImageFromUrl(
    strapi,
    'https://visitayodhyarammandir.com/wp-content/uploads/2024/12/cropped-cropped-file-10-1.png',
    'site-logo.png'
  );

  if (logoId) {
    await strapi.documents('api::global.global').update({
      documentId: global.documentId,
      data: { logo: logoId },
    });
  }
}

export default {
  register() {},

  async bootstrap({ strapi }: { strapi: Core.Strapi }) {
    await seedCategories(strapi);
    await seedSiteSettings(strapi);
    await enablePublicPermissions(strapi);

    const shouldImport =
      process.env.IMPORT_WORDPRESS === 'true' ||
      !existsSync(join(strapi.dirs.app.root, '.wordpress-imported'));

    if (shouldImport) {
      try {
        await importWordPressPosts(strapi);
        writeFileSync(join(strapi.dirs.app.root, '.wordpress-imported'), new Date().toISOString());
      } catch (error) {
        console.error('WordPress import failed:', error);
      }
    }

    await seedLogo(strapi);
  },
};
