import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * A browser paints nothing until the style files in <head> have arrived. Below the opening picture they
 * hold back only the app, which still waits for them and so never shows unstyled.
 */
function stylesBelowPoster(): Plugin {
  return {
    name: 'styles-below-poster',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const styles: string[] = [];
        const root = '<div id="root">';
        const rest = html.replace(/\s*(<link rel="stylesheet"[^>]* href="\/assets\/[^>]+>)/g, (_, link: string) => {
          styles.push(link);
          return '';
        });
        if (!styles.length || !rest.includes(root)) {
          throw new Error('index.html: no style files or no #root found, so the opening picture would show late');
        }
        if (rest.includes('/src/poster/')) {
          throw new Error('index.html: a tiny opening picture is missing from src/poster, restore it from git');
        }
        return rest.replace(root, `${styles.join('\n    ')}\n    ${root}`);
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stylesBelowPoster()],
  assetsInclude: ['**/*.wgsl'],
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-maplibre', test: /node_modules[\\/]maplibre-gl/ },
            { name: 'vendor-three', test: /node_modules[\\/]three/ },
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|zustand|lucide-react)/ },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
