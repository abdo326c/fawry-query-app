import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';

function copyRootStaticAssetsPlugin() {
  return {
    name: 'copy-root-static-assets',
    closeBundle() {
      const rootDir = import.meta.dirname;
      const outDir = path.resolve(rootDir, 'dist');
      if (!fs.existsSync(outDir)) return;

      const entries = fs.readdirSync(rootDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name === 'eslint.config.js' || entry.name === 'playwright.config.ts' || entry.name === 'vite.config.ts') continue;
        if (/\.(?:js|css|png|svg|ico)$/i.test(entry.name) || entry.name === 'manifest.json') {
          fs.copyFileSync(
            path.join(rootDir, entry.name),
            path.join(outDir, entry.name)
          );
        }
      }
      const copyDirRecursive = (srcDir: string, destDir: string) => {
        if (!fs.existsSync(srcDir)) return;
        fs.mkdirSync(destDir, { recursive: true });
        for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
          const srcPath = path.join(srcDir, item.name);
          const destPath = path.join(destDir, item.name);
          if (item.isDirectory()) {
            copyDirRecursive(srcPath, destPath);
          } else if (item.isFile()) {
            fs.copyFileSync(srcPath, destPath);
          }
        }
      };
      copyDirRecursive(path.join(rootDir, 'vendor'), path.join(outDir, 'vendor'));
    }
  };
}

export default defineConfig({
  plugins: [react(), copyRootStaticAssetsPlugin()],
  worker: {
    format: 'es',
    rollupOptions: {
      external: [/^https?:\/\//]
    }
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, 'index.html'),
        react: path.resolve(import.meta.dirname, 'react.html')
      },
      external: [/^https?:\/\//],
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'vendor-react';
          }
          if (
            id.includes('node_modules/motion') ||
            id.includes('node_modules/framer-motion') ||
            id.includes('node_modules/number-flow') ||
            id.includes('node_modules/bezier-easing') ||
            id.includes('node_modules/@dnd-kit')
          ) {
            return 'vendor-motion';
          }
          if (/src[\\/]components[\\/]bm[\\/]/.test(id)) {
            return 'react-bm';
          }
          if (id.includes('src/components/')) {
            return 'react-views';
          }
          if (id.endsWith('/dashboard.js') || id.endsWith('\\dashboard.js')) {
            return 'feature-dashboard';
          }
          if (id.endsWith('/erp-export.js') || id.endsWith('\\erp-export.js')) {
            return 'feature-erp';
          }
          if (id.endsWith('/auto-matcher.js') || id.endsWith('\\auto-matcher.js')) {
            return 'feature-automatcher';
          }
          if (id.endsWith('/admin-audit.js') || id.endsWith('\\admin-audit.js')) {
            return 'feature-admin';
          }
          if (id.endsWith('/settlement.js') || id.endsWith('\\settlement.js')) {
            return 'feature-settlement';
          }
          if (id.endsWith('/foreign-ui.js') || id.endsWith('\\foreign-ui.js') || /[\\/]foreign-import-ui\.js$/.test(id)) {
            return 'feature-foreign';
          }
          if (id.endsWith('/students-ui.js') || id.endsWith('\\students-ui.js')) {
            return 'feature-students';
          }
          if (id.endsWith('/mappings-fixes-ui.js') || id.endsWith('\\mappings-fixes-ui.js')) {
            return 'feature-mappings-fixes';
          }
          if (id.endsWith('/payment-links-ui.js') || id.endsWith('\\payment-links-ui.js')) {
            return 'feature-payment-links';
          }
          if (id.endsWith('/export-templates-ui.js') || id.endsWith('\\export-templates-ui.js')) {
            return 'feature-export-templates';
          }
          if (id.endsWith('/ar-integration-ui.js') || id.endsWith('\\ar-integration-ui.js')) {
            return 'feature-ar-integration';
          }
          if (id.endsWith('/tx-bulk-history-ui.js') || id.endsWith('\\tx-bulk-history-ui.js')) {
            return 'feature-tx-bulk-history';
          }
        }
      }
    }
  },
  test: {
    environment: 'jsdom',
    // Loading the whole app (app.js) into jsdom takes ~4s on a busy machine; 5s default flaked.
    testTimeout: 20000,
    // agent/worktree copies of the repo live under .claude/ — never collect their tests
    exclude: ['**/node_modules/**', '**/dist/**', '.claude/**', 'e2e/**']
  }
});
