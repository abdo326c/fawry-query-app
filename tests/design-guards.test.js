// @vitest-environment node
// Guards for the design review: readable colours, real icon names, readable text sizes and keyboard access.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');
const css = read('styles.css');
const screens = ['index.html', ...fs.readdirSync(root).filter(f => f.endsWith('.js') && !['sw.js', 'eslint.config.js'].includes(f))];

const rgb = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const luminance = (color) => {
    const [r, g, b] = color.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
};
const themeBlock = (selector) => css.slice(css.indexOf(`${selector} {`), css.indexOf('\n}', css.indexOf(`${selector} {`)));
const token = (block, name) => block.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))[1];

describe('design guards', () => {
    test.each([['dark', ':root'], ['light', ':root.light']])('status colours are readable on their own tint in the %s theme', (_name, selector) => {
        const block = themeBlock(selector);
        const card = rgb(token(block, 'bg-card'));
        for (const name of ['primary', 'success', 'warning', 'danger', 'info', 'violet', 'text-muted']) {
            const color = rgb(token(block, name));
            const tinted = color.map((v, i) => v * 0.14 + card[i] * 0.86);
            expect(contrast(color, tinted), name).toBeGreaterThanOrEqual(4.5);
        }
    });

    test('screens use theme colours, not colours that only suit the dark theme', () => {
        for (const file of screens) {
            expect(read(file).match(/#(?:10b981|38bdf8|a855f7|c084fc|f59e0b|60a5fa|eab308)\b/gi), file).toBeNull();
        }
    });

    test('every icon exists in the bundled icon set', () => {
        const lucide = createRequire(import.meta.url)('lucide');
        const known = lucide.icons || lucide;
        const missing = screens.flatMap(file => [...read(file).matchAll(/data-lucide=\\?["']([a-z0-9-]+)["']/g)]
            .map(m => m[1])
            .filter(name => !known[name.replace(/(^|-)([a-z0-9])/g, (_, _dash, c) => c.toUpperCase())])
            .map(name => `${file}: ${name}`));
        expect(missing).toEqual([]);
    });

    test('no text in the stylesheet or page is smaller than 11 pixels', () => {
        for (const text of [css, html]) {
            const small = [...text.matchAll(/font-size: ?(0?\.\d+)rem/g)].map(m => Number(m[1])).filter(n => n * 14 < 11);
            expect(small).toEqual([]);
        }
    });

    test('mouse-only controls are marked for the keyboard', () => {
        for (const marker of ['class="th-sort-trigger"', 'class="foreign-sort-trigger"', 'class="th-filter-wrapper"', 'data-dash-drill=']) {
            const tags = html.match(new RegExp(`<[^>]*${marker}[^>]*>`, 'g'));
            expect(tags.length).toBeGreaterThan(0);
            tags.forEach(tag => expect(tag).toMatch(/role="button" tabindex="0" data-key-click/));
        }
    });
});
