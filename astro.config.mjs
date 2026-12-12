import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import sitemap from '@astrojs/sitemap';

// A paragraph that holds only an SVG diagram becomes a figure with an
// "Open full size" link, so the diagram can be opened and zoomed on a phone.
function diagramFigures() {
  const isBlank = (n) => n.type === 'text' && !n.value.trim();
  const visit = (node) => {
    if (!node.children) return;
    node.children = node.children.map((child) => {
      if (child.type === 'element' && child.tagName === 'p') {
        const kids = child.children.filter((c) => !isBlank(c));
        const img = kids.length === 1 ? kids[0] : null;
        const src = img?.type === 'element' && img.tagName === 'img' ? String(img.properties?.src ?? '') : '';
        if (src.endsWith('.svg')) {
          return {
            type: 'element',
            tagName: 'figure',
            properties: { className: ['diagram'] },
            children: [
              { ...img, properties: { ...img.properties, className: ['zoomable'] } },
              {
                type: 'element',
                tagName: 'figcaption',
                properties: {},
                children: [{
                  type: 'element',
                  tagName: 'a',
                  properties: { href: src, className: ['link'], dataZoom: '' },
                  children: [{ type: 'text', value: 'Zoom diagram' }],
                }],
              },
            ],
          };
        }
      }
      visit(child);
      return child;
    });
  };
  return (tree) => visit(tree);
}

export default defineConfig({
  site: 'https://nitinjain999.github.io',
  devToolbar: { enabled: false },
  integrations: [sitemap()],
  markdown: { rehypePlugins: [diagramFigures] },
  vite: { plugins: [tailwindcss()] },
});
