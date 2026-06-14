/**
 * Import posts and categories from visitayodhyarammandir.com (WordPress).
 *
 * Usage:
 *   1. Create a Full Access API token in Strapi admin (Settings → API Tokens)
 *   2. Start Strapi: npm run develop
 *   3. Run: STRAPI_API_TOKEN=your_token npm run import:wordpress
 */

const WORDPRESS_URL = 'https://visitayodhyarammandir.com';
const STRAPI_URL = process.env.STRAPI_URL || 'http://localhost:1337';
const STRAPI_API_TOKEN = process.env.STRAPI_API_TOKEN;

if (!STRAPI_API_TOKEN) {
  console.error('Missing STRAPI_API_TOKEN. Create one in Strapi admin → Settings → API Tokens.');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${STRAPI_API_TOKEN}`,
  'Content-Type': 'application/json',
};

async function wpFetch(path) {
  const res = await fetch(`${WORDPRESS_URL}/wp-json/wp/v2${path}`);
  if (!res.ok) {
    throw new Error(`WordPress API error ${res.status} for ${path}`);
  }
  return res.json();
}

async function strapiFetch(path, options = {}) {
  const res = await fetch(`${STRAPI_URL}/api${path}`, {
    ...options,
    headers: { ...headers, ...options.headers },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Strapi API error ${res.status} for ${path}: ${body}`);
  }

  if (res.status === 204) {
    return null;
  }

  return res.json();
}

async function getAllWpPosts() {
  const posts = [];
  let page = 1;

  while (true) {
    const batch = await wpFetch(`/posts?per_page=100&page=${page}&_embed=1`);
    if (!batch.length) {
      break;
    }
    posts.push(...batch);
    page += 1;
  }

  return posts;
}

async function getStrapiCategories() {
  const res = await strapiFetch('/categories?pagination[pageSize]=100&publicationState=preview');
  return res.data || [];
}

async function getStrapiBlogs() {
  const res = await strapiFetch('/blogs?pagination[pageSize]=100&publicationState=preview');
  return res.data || [];
}

async function uploadImageFromUrl(imageUrl, fileName) {
  const imageRes = await fetch(imageUrl);
  if (!imageRes.ok) {
    return null;
  }

  const blob = await imageRes.blob();
  const formData = new FormData();
  formData.append('files', blob, fileName);

  const uploadRes = await fetch(`${STRAPI_URL}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${STRAPI_API_TOKEN}` },
    body: formData,
  });

  if (!uploadRes.ok) {
    return null;
  }

  const files = await uploadRes.json();
  return files[0]?.id ?? null;
}

function stripHtml(html) {
  return html.replace(/<[^>]*>/g, '').trim();
}

async function main() {
  console.log('Fetching WordPress posts...');
  const [wpPosts, strapiCategories, existingBlogs] = await Promise.all([
    getAllWpPosts(),
    getStrapiCategories(),
    getStrapiBlogs(),
  ]);

  const categoryBySlug = Object.fromEntries(
    strapiCategories.map((cat) => [cat.slug, cat.documentId])
  );

  const existingSlugs = new Set(existingBlogs.map((blog) => blog.slug));
  const featuredSlugs = new Set(wpPosts.slice(0, 5).map((post) => post.slug));

  console.log(`Found ${wpPosts.length} WordPress posts, ${existingSlugs.size} already in Strapi.`);

  for (const post of wpPosts) {
    if (existingSlugs.has(post.slug)) {
      console.log(`Skipping (exists): ${post.slug}`);
      continue;
    }

    const categoryIds = (post.categories || [])
      .map(async (wpCatId) => {
        const wpCat = await wpFetch(`/categories/${wpCatId}`);
        return categoryBySlug[wpCat.slug];
      });

    const resolvedCategoryIds = (await Promise.all(categoryIds)).filter(Boolean);

    let featuredImageId = null;
    const embeddedMedia = post._embedded?.['wp:featuredmedia']?.[0];
    if (embeddedMedia?.source_url) {
      const fileName = embeddedMedia.source_url.split('/').pop() || `${post.slug}.jpg`;
      featuredImageId = await uploadImageFromUrl(embeddedMedia.source_url, fileName);
    }

    const seoDescription =
      post.yoast_head_json?.description || stripHtml(post.excerpt?.rendered || '').slice(0, 160);

    const payload = {
      data: {
        title: stripHtml(post.title.rendered),
        slug: post.slug,
        excerpt: stripHtml(post.excerpt?.rendered || ''),
        contentHtml: post.content?.rendered || '',
        seoDescription,
        authorName: post.yoast_head_json?.author || 'Kirti',
        isFeatured: featuredSlugs.has(post.slug),
        publishedAt: post.date,
        categories: resolvedCategoryIds,
        ...(featuredImageId ? { featuredImage: featuredImageId } : {}),
      },
    };

    await strapiFetch('/blogs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    console.log(`Imported: ${post.slug}`);
  }

  console.log('Import complete.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
