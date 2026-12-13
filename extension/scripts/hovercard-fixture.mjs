/** Evaluate production policies in the controller fixture's clock and DOM realm. */
import fs from 'node:fs';
import { parseAst } from 'rollup/parseAst';

function declarations(module, include) {
    const source = fs.readFileSync(new URL('../src/' + module + '.js', import.meta.url), 'utf8');
    return parseAst(source).body.map(node => node.type === 'ExportNamedDeclaration' ? node.declaration : node)
        .filter(node => node && include(node))
        .map(node => source.slice(node.start, node.end)).join('\n');
}

const functions = node => node.type === 'FunctionDeclaration';
const constant = (node, names) => node.type === 'VariableDeclaration' &&
    node.declarations.some(declaration => names.includes(declaration.id.name));

export const controllerSource = [
    declarations('shared/account-metadata', functions),
    declarations('content/hovercard-data', functions),
    declarations('content/hovercard-view', node => constant(node, ['CARD_ID'])),
    declarations('content/hovercard', node => functions(node) || constant(node, ['TOUCH', 'HOVER_INTENT_MS']) ||
        (node.type === 'ClassDeclaration' && node.id.name === 'HovercardController'))
].join('\n');
