/**
 * Child-process helper: registers a load hook that prints every module the process loads (one URL per
 * line, prefixed GRAPH ) so a test can assert what an entry point pulls in.
 * Usage: node --import <this file> -e "await import('<specifier>')"
 */
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
  export async function load(url, context, next) {
    if (!url.startsWith('node:')) console.log('GRAPH ' + url);
    return next(url, context);
  }
`));
