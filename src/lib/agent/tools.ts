/**
 * Tool registry: JSON schemas shown to the model + execution dispatch.
 * v1 toolset (DESIGN §5): browser control on target tabs + webfetch.
 */

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

const ref = {
  type: 'integer',
  description: 'Element ref id from get_page_snapshot',
};

export const TOOL_SCHEMAS: ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'list_tabs',
      description: 'List open browser tabs with id, title, url.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_tab',
      description:
        'Open a new tab at the given URL. The new tab is automatically under your control.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'URL to open' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_tab',
      description: 'Close a tab by id.',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'integer' } },
        required: ['tabId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: 'Navigate the target tab to a URL.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_page_snapshot',
      description:
        'Get a structured snapshot of the page: interactive elements (buttons, links, inputs, …) with ref ids, roles, accessible names, and positions. Use ref ids for all subsequent actions. Refresh after navigation or major changes.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_text',
      description:
        'Get the visible text of the page (or of one element by ref). For long pages prefer webfetch instead.',
      parameters: {
        type: 'object',
        properties: { ref: { ...ref, description: 'Optional element ref; omit for whole page' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click',
      description: 'Click the element with the given ref.',
      parameters: { type: 'object', properties: { ref }, required: ['ref'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'type_text',
      description:
        'Type text into the input/textarea with the given ref. Set submit=true to submit the enclosing form (Enter + requestSubmit) — use this for answer boxes; prefer the fill_and_submit convenience tool when you just want click→type→submit.',
      parameters: {
        type: 'object',
        properties: { ref, text: { type: 'string' }, submit: { type: 'boolean' } },
        required: ['ref', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'select_option',
      description: 'Choose an option in a <select> by its value or visible text.',
      parameters: {
        type: 'object',
        properties: { ref, value: { type: 'string' } },
        required: ['ref', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'press_key',
      description: 'Press a keyboard key (e.g. "Enter", "Escape", "Tab"). Optionally target an element ref.',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string' }, ref: { ...ref, description: 'Optional target element' } },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll',
      description: 'Scroll the page or a specific element.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['up', 'down'] },
          amount: { type: 'integer', description: 'Pixels; default ~800' },
          ref: { ...ref, description: 'Optional: scroll this element into view' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hover',
      description: 'Hover over an element (menus, tooltips).',
      parameters: { type: 'object', properties: { ref }, required: ['ref'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait_for',
      description:
        'Wait until text appears on the page, a CSS selector matches, or navigation settles. Use after actions that trigger loads.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          selector: { type: 'string' },
          timeoutMs: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fill_and_submit',
      description:
        'Convenience: type text into the field with the given ref and submit the enclosing form (for answer boxes / search boxes). Equivalent to type_text with submit=true.',
      parameters: {
        type: 'object',
        properties: { ref, text: { type: 'string' } },
        required: ['ref', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait_for_permission',
      description:
        'Wait (bounded, up to 60s) until the user grants agent control of a tab. Call this after a denial with error ERR_NO_TARGET or ERR_TAB_NOT_DESIGNATED instead of retrying the blocked tool in a loop. Returns {granted, tabId} or {granted:false, user_action} on timeout.',
      parameters: {
        type: 'object',
        properties: { timeoutMs: { type: 'integer', description: 'Max wait; default 10000' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'webfetch',
      description:
        'Fetch a URL headlessly (no browser tab) and return metadata + a short excerpt. The full document is stored under a fetchId; use webfetch_read to page through or search it. Prefer this over navigating for reading articles/docs.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          maxChars: { type: 'integer', description: 'Excerpt size; default 4000' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'webfetch_read',
      description:
        'Read more of a previously fetched document: sequential paging (offset/limitChars) or keyword search (query) returning matching excerpts.',
      parameters: {
        type: 'object',
        properties: {
          fetchId: { type: 'string' },
          offset: { type: 'integer' },
          limitChars: { type: 'integer' },
          query: { type: 'string', description: 'Keyword to find; returns excerpts with offsets' },
        },
        required: ['fetchId'],
      },
    },
  },
];

