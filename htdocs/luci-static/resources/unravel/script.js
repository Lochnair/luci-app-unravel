'use strict';
'require baseclass';
'require dom';
'require form';
'require rpc';
'require uci';
'require ui';

// The options a script law declares, read from `unravel --config-schema
// --script` through luci.unravel, edited as the UCI options unravel's OpenWrt
// converter (/usr/libexec/unravel-uci.uc) turns back into JSON.

const callScripts = rpc.declare({
	object: 'luci.unravel',
	method: 'scripts',
	expect: { scripts: [] }
});

const callSchema = rpc.declare({
	object: 'luci.unravel',
	method: 'schema',
	params: [ 'path' ]
});

// Options of a law section that are not the script's own.
const RESERVED = [ 'instance', 'type', 'path' ];
const UCI_NAME = /^[A-Za-z0-9_]+$/;
const SCALARS = [ 'boolean', 'number', 'integer', 'string' ];
// What the converter converts; anything else reaches unravel as a string.
const NUMBER = /^-?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][-+]?[0-9]+)?$/;
const INTEGER = /^-?[0-9]+$/;
// Option names and values come from scripts and users, so lookups keyed by
// them use objects without a prototype: `constructor` is a valid option.
const dict = (entries) => Object.assign(Object.create(null), entries);

const BOOLEANS = dict({
	'1': '1', 'true': '1', 'yes': '1', 'y': '1', 'on': '1', 'enabled': '1',
	'0': '0', 'false': '0', 'no': '0', 'n': '0', 'off': '0', 'disabled': '0'
});

// A stored option of the law section, never an inherited property.
function stored(section, name) {
	return (section != null && Object.prototype.hasOwnProperty.call(section, name)) ? section[name] : undefined;
}

const scriptPath = (v) => typeof v === 'string' && /^\/.+\.lua$/.test(v);

function listScripts() {
	return L.resolveDefault(callScripts(), []);
}

// Successful reads are kept for the page's lifetime; `refresh` reads again.
const schemas = dict();

function loadSchema(path, refresh) {
	if (refresh)
		delete schemas[path];
	if (!schemas[path]) {
		schemas[path] = callSchema(path).then(
			(reply) => reply?.schema ? { schema: reply.schema } : { error: reply?.error ?? _('No answer from luci.unravel') },
			(e) => ({ error: _('Cannot ask the router: %s').format(e.message) }));
		schemas[path].then((result) => {
			if (result.error)
				delete schemas[path];
		});
	}
	return schemas[path];
}

// The one type a schema allows besides null, if there is one.
function singleType(node) {
	const types = (Array.isArray(node?.type) ? node.type : [ node?.type ])
		.filter((t) => t != null && t !== 'null');
	return types.length === 1 ? types[0] : null;
}

// The options UCI can hold, keep in step with the converter: scalars and
// lists of scalars, with tables flattened as `table_field`. Lists of tables
// or of lists, names UCI can't spell and names the converter can't tell
// apart can only be set in a JSON or TOML configuration.
function fields(schema) {
	const found = [], unsupported = [], names = dict();

	(function walk(properties, prefix, path, titles) {
		for (const key of Object.keys(properties ?? {})) {
			if (!path.length && key === 'path')
				continue;
			const node = properties[key] ?? {};
			const at = path.concat(key);
			const label = at.join('.');
			if (!UCI_NAME.test(key)) {
				unsupported.push({ label, reason: _('its name is not a UCI option name') });
				continue;
			}
			const uci = prefix + key;
			(names[uci] = names[uci] ?? []).push(label);
			const type = singleType(node);
			const title = node.title ?? key;
			if (type === 'object') {
				walk(node.properties, uci + '_', at, titles.concat(title));
				continue;
			}
			if (type === 'array') {
				const items = node.items != null ? singleType(node.items) : null;
				if (node.items != null && !SCALARS.includes(items)) {
					unsupported.push({ label, uci, reason: items === 'object' ? _('it is a list of tables')
						: items === 'array' ? _('it is a list of lists') : _('its elements have no single type') });
					continue;
				}
				found.push({ uci, label, group: titles, title, node, list: true });
				continue;
			}
			if (!SCALARS.includes(type)) {
				unsupported.push({ label, uci, reason: _('it has no single type') });
				continue;
			}
			found.push({ uci, label, group: titles, title, node, list: false });
		}
	})(schema?.properties, '', [], []);

	const usable = [];
	for (const f of found) {
		if (RESERVED.includes(f.uci))
			unsupported.push({ label: f.label, uci: f.uci, reason: _('the law section uses its name') });
		else if (names[f.uci].length > 1)
			unsupported.push({ label: f.label, uci: f.uci,
				reason: _('its UCI name %s also stands for %s').format(f.uci,
					names[f.uci].filter((l) => l !== f.label).join(', ')) });
		else
			usable.push(f);
	}
	// Top-level options first, then each table under its heading.
	usable.sort((a, b) => (a.group.length > 0) - (b.group.length > 0));
	return { fields: usable, unsupported };
}

function show(value) {
	if (typeof value === 'boolean')
		return value ? _('on') : _('off');
	if (Array.isArray(value))
		return value.length ? value.map(show).join(', ') : _('empty');
	return `${value}`;
}

// Why `text` is not a valid value for `node`, or true.
function check(node, text) {
	const type = singleType(node);
	const value = (type === 'number' || type === 'integer') ? text.trim() : text;
	if (type === 'number' && !NUMBER.test(value))
		return _('Expecting a number');
	if (type === 'integer' && !INTEGER.test(value))
		return _('Expecting a whole number');
	if (type === 'boolean' && BOOLEANS[value.trim().toLowerCase()] == null)
		return _('Expecting on or off');
	if (type === 'number' || type === 'integer') {
		const n = +value;
		for (const [ keyword, holds, message ] of [
			[ 'minimum', (b) => n >= b, _('Must be at least %s') ],
			[ 'maximum', (b) => n <= b, _('Must be at most %s') ],
			[ 'exclusiveMinimum', (b) => n > b, _('Must be above %s') ],
			[ 'exclusiveMaximum', (b) => n < b, _('Must be below %s') ]
		])
			if (typeof node[keyword] === 'number' && !holds(node[keyword]))
				return message.format(node[keyword]);
	}
	// The UCI spellings of a boolean are compared as on or off.
	const flag = BOOLEANS[value.trim().toLowerCase()];
	if (Array.isArray(node.enum) && !node.enum.some((c) =>
		typeof c === 'number' ? NUMBER.test(value) && +value === c
		: typeof c === 'boolean' ? flag === (c ? '1' : '0')
		: `${c}` === value))
		return _('Must be one of %s').format(node.enum.map(show).join(', '));
	return true;
}

function validator(node) {
	return (value) => (value == null || value === '') ? true : check(node, `${value}`);
}

// The free-form editor used when the script's options can't be read: one
// `name = value` line per value, a repeated name makes a list.
function freeformText(section) {
	const lines = [];
	for (const k of Object.keys(section).filter((k) => k[0] !== '.' && !RESERVED.includes(k)).sort())
		for (const v of L.toArray(section[k]))
			lines.push('%s = %s'.format(k, /[\r\n]|^"/.test(v) ? JSON.stringify(v) : v));
	return lines.join('\n');
}

function parseFreeform(text) {
	const opts = dict();
	const lines = (text ?? '').split(/\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trimStart();
		if (line === '' || line[0] === '#')
			continue;
		const m = line.match(/^([A-Za-z0-9_]+)[ \t]*=[ \t]?(.*)$/s);
		if (!m)
			return _('Line %d: expecting name = value, with letters, digits or underscores in the name').format(i + 1);
		if (RESERVED.includes(m[1]))
			return _('Line %d: "%s" is managed by the form').format(i + 1, m[1]);
		let entry = m[2];
		if (entry.startsWith('"')) {
			try {
				entry = JSON.parse(entry);
			}
			catch (e) {
				return _('Invalid quoted value on line %d').format(i + 1);
			}
		}
		if (entry === '')
			return _('Line %d: UCI cannot store an empty value').format(i + 1);
		(opts[m[1]] = opts[m[1]] ?? []).push(entry);
	}
	return opts;
}

function sameValue(a, b) {
	return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// Every option of the law section that is the script's own, as one field.
// It renders its own widgets, so choosing another script only replaces them:
// nothing is staged, and other fields keep their unsaved input.
const ScriptOptions = form.Value.extend({
	__init__() {
		this.super('__init__', arguments);
		this.title = '';
		this.retain = true;
		this.state = dict();
	},

	cfgvalue() { return null; },
	formvalue() { return null; },
	textvalue() { return ''; },

	renderWidget(section_id) {
		const container = E('div', { 'style': 'flex:1 1 100%; min-width:0' });
		this.state[section_id] = { container };
		const path = uci.get('unravel', section_id, 'path');
		return this.reload(section_id, path).then(() => container);
	},

	// Shows the options of the script at `path`. `refresh` reads the
	// script again and keeps what was typed for the options it still has.
	reload(section_id, path, refresh) {
		const state = this.state[section_id];
		if (!state)
			return Promise.resolve();
		if (!refresh && state.path === path && state.kind != null)
			return Promise.resolve();

		const typed = (refresh && state.path === path) ? this.typedValues(section_id) : null;
		const token = state.token = {};
		state.path = path;

		if (!scriptPath(path)) {
			Object.assign(state, { kind: 'empty', fields: null });
			dom.content(state.container, E('p', {}, E('em', {}, [ _('Choose a script to see the options it takes.') ])));
			return Promise.resolve();
		}

		state.kind = 'loading';
		dom.content(state.container, E('p', { 'class': 'spinning' }, [ _('Reading the options of %s…').format(path) ]));
		return loadSchema(path, refresh).then((result) => {
			if (state.token !== token)
				return;
			if (result.error)
				this.renderFreeform(section_id, path, result.error, typed);
			else
				this.renderFields(section_id, path, result.schema, typed);
		});
	},

	header(section_id, path, extra) {
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, [ _('Script options') ]),
			E('div', { 'class': 'cbi-value-field' }, [
				// Themes right-align a field whose direct child is a button.
				E('div', {}, E('button', {
					'class': 'cbi-button cbi-button-neutral',
					'click': ui.createHandlerFn(this, () => this.reload(section_id,
						this.section.formvalue(section_id, 'path') ?? path, true))
				}, [ _('Reload options') ])),
				E('div', { 'class': 'cbi-value-description' }, [
					_('Read from the script. Reload after editing it. Options left empty use the script\'s default.')
				].concat(extra ?? []))
			])
		]);
	},

	renderFields(section_id, path, schema, typed) {
		const state = this.state[section_id];
		const { fields: found, unsupported } = fields(schema);
		const section = uci.get('unravel', section_id) ?? {};
		const values = typed?.values ?? dict();
		const declared = new Set(found.map((f) => f.uci));
		const fixed = new Set(unsupported.map((u) => u.uci).filter((n) => n != null));
		const leftover = Object.keys(section)
			.filter((k) => k[0] !== '.' && !RESERVED.includes(k) && !declared.has(k)).sort();

		const nodes = [ this.header(section_id, path) ];
		if (!found.length && !unsupported.length)
			nodes.push(E('p', {}, E('em', {}, [ _('This script takes no options.') ])));

		let group = null;
		for (const f of found) {
			const heading = f.group.join(' › ');
			if (heading !== '' && heading !== group)
				nodes.push(E('h4', {}, [ heading ]));
			group = heading;
			f.widget = this.widget(section_id, f, f.uci in values ? values[f.uci] : stored(section, f.uci));
			const unit = f.node.unit ? ' (%s)'.format(f.node.unit) : '';
			const description = f.node.description ? [ f.node.description, E('br') ] : [];
			description.push(_('UCI option'), ' ', E('code', {}, [ f.uci ]));
			nodes.push(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title', 'for': 'widget.' + this.fieldId(section_id, f) }, [ f.title + unit ]),
				E('div', { 'class': 'cbi-value-field' }, [
					f.widget.render(),
					E('div', { 'class': 'cbi-value-description' }, description)
				])
			]));
		}

		if (unsupported.length)
			nodes.push(E('div', { 'class': 'cbi-section-descr' }, [
				_('Only a JSON or TOML configuration can set these, so they keep their defaults here:'),
				E('ul', {}, unsupported.map((u) => E('li', {}, [ E('code', {}, [ u.label ]), ': ', u.reason ])))
			]));

		if (leftover.length)
			nodes.push(E('div', { 'class': 'alert-message warning' }, [
				_('Removed on save, because unravel won\'t start an instance with options its script can\'t take:'),
				' ',
				E('span', {}, leftover.map((k, i) => E('span', {}, [ i ? ', ' : '', E('code', {}, [ k ]),
					fixed.has(k) ? ' ' + _('(JSON or TOML only)') : '' ])))
			]));

		Object.assign(state, { kind: 'fields', fields: found, leftover });
		dom.content(state.container, nodes);
	},

	renderFreeform(section_id, path, error, typed) {
		const state = this.state[section_id];
		const section = uci.get('unravel', section_id) ?? {};
		// What was typed, in the text editor or over the stored options.
		let text = typed?.text;
		if (text == null) {
			const shown = dict(section);
			for (const k in typed?.values ?? {}) {
				const v = typed.values[k];
				if (v === '' || (Array.isArray(v) && !v.length))
					delete shown[k];
				else
					shown[k] = v;
			}
			text = freeformText(shown);
		}
		const textarea = new ui.Textarea(text, {
			id: this.cbid(section_id) + '.freeform',
			rows: 6,
			monospace: true,
			optional: true,
			validate: (value) => {
				const parsed = parseFreeform(value);
				return typeof parsed === 'string' ? parsed : true;
			}
		});
		const initial = freeformText(section);

		dom.content(state.container, [
			this.header(section_id, path),
			E('div', { 'class': 'alert-message warning' }, [
				_('Cannot read the options of %s:').format(path),
				E('pre', { 'style': 'white-space:pre-wrap; margin:.5em 0 0' }, [ error ])
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title', 'for': 'widget.' + this.cbid(section_id) + '.freeform' }, [ _('Options as text') ]),
				E('div', { 'class': 'cbi-value-field' }, [
					textarea.render(),
					E('div', { 'class': 'cbi-value-description' }, [
						_('One option per line as name = value. Repeat a name to make a list. Use JSON quotes for a value that contains a line break. Tables are written as table_field.')
					])
				])
			])
		]);
		Object.assign(state, { kind: 'freeform', textarea, initial, fields: null });
	},

	fieldId(section_id, f) {
		return '%s.%s'.format(this.cbid(section_id), f.uci);
	},

	widget(section_id, f, stored) {
		const node = f.node;
		const id = this.fieldId(section_id, f);
		const type = singleType(node);
		const hasDefault = node.default !== undefined;

		if (f.list)
			return new ui.DynamicList(L.toArray(stored), null, {
				id,
				optional: true,
				// DynamicList drops repeated values otherwise, and saving
				// would rewrite a list such as [1, 1, 2].
				allowduplicates: node.uniqueItems !== true,
				placeholder: hasDefault && node.default.length ? _('Default: %s').format(show(node.default)) : null,
				validate: node.items ? validator(node.items) : null
			});

		const value = Array.isArray(stored) ? stored[0] : stored;
		if (type === 'boolean' || Array.isArray(node.enum)) {
			// Choice keys come from the script, so any name, hasOwnProperty
			// included, can be one.
			const choices = dict();
			choices[''] = hasDefault ? _('Default (%s)').format(show(node.default)) : _('Default');
			if (type === 'boolean') {
				// An enum can allow only one of them.
				const allowed = (c) => !Array.isArray(node.enum) || node.enum.includes(c);
				if (allowed(true))
					choices['1'] = _('On');
				if (allowed(false))
					choices['0'] = _('Off');
			}
			else {
				for (const c of node.enum)
					choices[`${c}`] = `${c}`;
			}
			// A stored value outside the choices stays visible, and invalid.
			const selected = (type === 'boolean' && value != null) ? (BOOLEANS[`${value}`.trim().toLowerCase()] ?? value) : value;
			if (selected != null && !(selected in choices))
				choices[selected] = selected;
			// ui.Select's constructor calls choices.hasOwnProperty(''), which
			// a choice of that name would shadow. Its other methods only
			// read the keys, so the choices are handed over afterwards.
			const select = new ui.Select(selected ?? '', { '': choices[''] }, {
				id,
				sort: Object.keys(choices),
				validate: validator(node)
			});
			select.choices = choices;
			return select;
		}

		const options = {
			id,
			optional: true,
			placeholder: hasDefault ? show(node.default) : null,
			validate: validator(node)
		};
		// A text input drops line breaks, which the next save would write.
		if (typeof value === 'string' && /[\r\n]/.test(value))
			return new ui.Textarea(value, Object.assign(options, { rows: value.split(/\r\n?|\n/).length }));
		return new ui.Textfield(value ?? '', options);
	},

	// The inputs as UCI values: a string or list, '' or [] for unset.
	fieldValue(f) {
		const v = f.widget.getValue();
		return f.list ? L.toArray(v).filter((x) => x !== '') : (v ?? '');
	},

	// What is typed but not saved, as UCI values by option name, and the
	// text editor's content if it is showing.
	typedValues(section_id) {
		const state = this.state[section_id];
		if (state?.kind === 'freeform') {
			const text = state.textarea.getValue();
			const opts = parseFreeform(text);
			return { text, values: typeof opts === 'string' ? dict() : opts };
		}
		if (state?.kind !== 'fields')
			return null;
		const values = dict();
		for (const f of state.fields)
			values[f.uci] = this.fieldValue(f);
		return { text: null, values };
	},

	isValid(section_id) {
		return this.getValidationError(section_id) === '';
	},

	getValidationError(section_id) {
		const state = this.state[section_id];
		if (state?.kind === 'loading')
			return _('The script\'s options are still being read');
		if (state?.kind === 'freeform' && !state.textarea.isValid())
			return state.textarea.getValidationError();
		for (const f of (state?.kind === 'fields' ? state.fields : [])) {
			f.widget.triggerValidation();
			if (!f.widget.isValid())
				return '%s: %s'.format(f.label, f.widget.getValidationError());
			if (f.list && f.node.items)
				for (const item of this.fieldValue(f)) {
					const problem = check(f.node.items, item);
					if (problem !== true)
						return '%s: %s'.format(f.label, problem);
				}
		}
		return '';
	},

	parse(section_id) {
		if (!this.isActive(section_id))
			return Promise.resolve();
		const error = this.getValidationError(section_id);
		if (error !== '')
			return Promise.reject(new TypeError(_('Script options: %s').format(error)));
		this.write(section_id);
		return Promise.resolve();
	},

	write(section_id) {
		const state = this.state[section_id];
		if (state?.kind === 'freeform') {
			const text = state.textarea.getValue();
			if (text === state.initial)
				return;
			const opts = parseFreeform(text);
			const section = uci.get('unravel', section_id) ?? {};
			for (const k of Object.keys(section))
				if (k[0] !== '.' && !RESERVED.includes(k) && !(k in opts))
					uci.unset('unravel', section_id, k);
			for (const k in opts) {
				const wasList = Array.isArray(section[k]);
				uci.set('unravel', section_id, k, wasList || opts[k].length > 1 ? opts[k] : opts[k][0]);
			}
			return;
		}
		if (state?.kind !== 'fields')
			return;

		const section = uci.get('unravel', section_id);
		for (const f of state.fields) {
			const value = this.fieldValue(f);
			const current = stored(section, f.uci);
			if (value === '' || (Array.isArray(value) && !value.length)) {
				if (current != null)
					uci.unset('unravel', section_id, f.uci);
			}
			// A textarea reads line breaks back as \n.
			else if (f.list ? !sameValue(L.toArray(current), value)
			         : !sameValue(current, value) && !(typeof current === 'string' && current.replace(/\r\n?/g, '\n') === value)) {
				// Booleans keep the spelling they were stored with.
				if (singleType(f.node) === 'boolean' && current != null && !Array.isArray(current)
				    && BOOLEANS[`${current}`.trim().toLowerCase()] === value)
					continue;
				uci.set('unravel', section_id, f.uci, value);
			}
		}
		for (const k of state.leftover)
			uci.unset('unravel', section_id, k);
	},

	remove() {}
});

return baseclass.extend({
	RESERVED,
	ScriptOptions,
	scriptPath,
	listScripts,
	loadSchema,
	fields,
	check
});
