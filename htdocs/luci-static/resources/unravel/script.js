'use strict';
'require baseclass';
'require dom';
'require form';
'require rpc';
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

function scriptValues(data, section_id) {
	const values = dict();
	for (const [name, value] of Object.entries(data.get('unravel', section_id) ?? {}))
		if (name[0] !== '.' && !RESERVED.includes(name))
			values[name] = value;
	return values;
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
			const items = singleType(node.items);
			if (type === 'array' && node.items?.type != null && !SCALARS.includes(items)) {
				unsupported.push({ label, reason: items === 'object' ? _('it is a list of tables')
					: items === 'array' ? _('it is a list of lists') : _('its elements have no single type') });
			}
			else if (type === 'array' || SCALARS.includes(type))
				found.push({ uci, label, group: titles, title, node, list: type === 'array' });
			else
				unsupported.push({ label, reason: _('it has no single type') });
		}
	})(schema?.properties, '', [], []);

	const usable = [];
	for (const f of found) {
		if (RESERVED.includes(f.uci))
			unsupported.push({ label: f.label, reason: _('the law section uses its name') });
		else if (names[f.uci].length > 1)
			unsupported.push({ label: f.label,
				reason: _('its UCI name %s also stands for %s').format(f.uci,
					names[f.uci].filter((l) => l !== f.label).join(', ')) });
		else
			usable.push(f);
	}
	// Top-level options first, then each table under its heading.
	usable.sort((a, b) => (a.group.length > 0) - (b.group.length > 0));
	return { fields: usable, unsupported, names };
}

function show(value) {
	if (typeof value === 'boolean')
		return value ? _('on') : _('off');
	if (Array.isArray(value))
		return value.length ? value.map(show).join(', ') : _('empty');
	return `${value}`;
}

// Convert only the types the UCI converter converts. An untyped list item
// stays a string even when one of its enum choices is a number or boolean.
function typedValue(node, text) {
	switch (singleType(node)) {
	case 'boolean': {
		const flag = BOOLEANS[text.trim().toLowerCase()];
		if (flag == null)
			throw new Error(_('Expecting on or off'));
		return flag === '1';
	}
	case 'integer':
		if (!INTEGER.test(text.trim()))
			throw new Error(_('Expecting a whole number'));
		// fall through
	case 'number':
		if (!NUMBER.test(text.trim()) || !Number.isFinite(+text))
			throw new Error(_('Expecting a number'));
		return +text;
	default:
		return text;
	}
}

function check(node, value) {
	if (typeof value === 'number') {
		for (const [ keyword, holds, message ] of [
			[ 'minimum', (b) => value >= b, _('Must be at least %s') ],
			[ 'maximum', (b) => value <= b, _('Must be at most %s') ],
			[ 'exclusiveMinimum', (b) => value > b, _('Must be above %s') ],
			[ 'exclusiveMaximum', (b) => value < b, _('Must be below %s') ]
		])
			if (typeof node?.[keyword] === 'number' && !holds(node[keyword]))
				throw new Error(message.format(node[keyword]));
	}
	if (node?.enum && !node.enum.some((choice) => sameValue(choice, value)))
		throw new Error(_('Must be one of %s').format(node.enum.map((c) => JSON.stringify(c)).join(', ')));
	return value;
}

function validationError(read, text) {
	try {
		read(text);
		return true;
	}
	catch (e) {
		return e.message;
	}
}

const asList = (value) => value == null ? [] : Array.isArray(value) ? value : [ value ];
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const quoteEntry = (value) => /[\r\n]|^"/.test(value) || value === '' ? JSON.stringify(value) : value;

function entry(text, line) {
	if (!text.startsWith('"'))
		return text;
	try {
		return JSON.parse(text);
	}
	catch (e) {
		throw new Error(_('Invalid quoted value on line %d').format(line));
	}
}

function listValue(text) {
	return text.split('\n').flatMap((line, i) => line === '' ? [] : [ entry(line, i + 1) ]);
}

function validateField(node, text) {
	if (text === '')
		return;
	const convert = (item, raw) => check(item, typedValue(item, raw));
	if (singleType(node) === 'array') {
		const items = listValue(text);
		if (items.length)
			check(node, items.map((raw) => convert(node.items, raw)));
	}
	else
		convert(node, text);
}

function freeformText(values) {
	return Object.keys(values).sort().flatMap((name) =>
		asList(values[name]).map((v) => name + ' = ' + quoteEntry(v))).join('\n');
}

function parseFreeform(text, original) {
	const values = dict();
	for (const [i, line] of text.split('\n').entries()) {
		if (!line.trim() || line.trimStart().startsWith('#'))
			continue;
		const m = line.trimStart().match(/^([A-Za-z0-9_]+)[ \t]*=[ \t]?(.*)$/s);
		if (!m)
			throw new Error(_('Line %d: expecting name = value, with letters, digits or underscores in the name').format(i + 1));
		const name = m[1];
		if (RESERVED.includes(name))
			throw new Error(_('Line %d: "%s" is managed by the form').format(i + 1, name));
		const value = entry(m[2], i + 1);
		if (value === '' && !Array.isArray(original[name]))
			throw new Error(_('Line %d: UCI cannot store an empty option').format(i + 1));
		if (name in values) {
			if (!Array.isArray(values[name]))
				values[name] = [ values[name] ];
			values[name].push(value);
		}
		else
			values[name] = Array.isArray(original[name]) ? [ value ] : value;
	}
	return values;
}

function row(title, id, input, description) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title', 'for': id ? 'widget.' + id : null }, [ title ]),
		E('div', { 'class': 'cbi-value-field' }, [
			input, E('div', { 'class': 'cbi-value-description' }, description)
		])
	]);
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
		const path = this.map.data.get('unravel', section_id, 'path');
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

		const keepDraft = refresh && state.path === path && (state.kind === 'fields' || state.kind === 'freeform');
		const data = this.map.data;
		if (!keepDraft)
			state.baseline = data.get('unravel', section_id, 'type') === 'script' ? scriptValues(data, section_id) : dict();
		let values = state.baseline;
		if (keepDraft) {
			try {
				values = this.values(state);
			}
			catch (e) {
				ui.addNotification(null, E('p', {}, [ e.message ]));
				return Promise.resolve();
			}
		}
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
				this.renderFreeform(section_id, path, result.error, values);
			else
				this.renderFields(section_id, path, result.schema, values);
		});
	},

	header(section_id, path) {
		const button = E('button', {
			'class': 'cbi-button cbi-button-neutral',
			'click': ui.createHandlerFn(this, () => this.reload(section_id,
				this.section.formvalue(section_id, 'path') ?? path, true))
		}, [ _('Reload options') ]);
		// Themes right-align a field whose direct child is a button.
		return row(_('Script options'), null, E('div', {}, button), [
			_("Read from the script. Reload after editing it. Options left empty use the script's default.")
		]);
	},

	renderFields(section_id, path, schema, values) {
		const state = this.state[section_id];
		const { fields: found, unsupported, names } = fields(schema);
		const leftover = Object.keys(values).filter((k) => !(k in names)).sort();

		const nodes = [ this.header(section_id, path) ];
		if (!found.length && !unsupported.length)
			nodes.push(E('p', {}, E('em', {}, [ _('This script takes no options.') ])));

		let group = null;
		for (const f of found) {
			const heading = f.group.join(' › ');
			if (heading !== '' && heading !== group)
				nodes.push(E('h4', {}, [ heading ]));
			group = heading;
			const id = this.cbid(section_id) + '.' + f.uci;
			f.widget = this.widget(id, f, values[f.uci]);
			const input = f.widget.render();
			f.initial = f.widget.getValue();
			const unit = f.node.unit ? ' (%s)'.format(f.node.unit) : '';
			const description = f.node.description ? [ f.node.description, E('br') ] : [];
			if (f.list)
				description.push(_('One entry per line. Use JSON quotes for an entry containing a line break.'), E('br'));
			description.push(_('UCI option'), ' ', E('code', {}, [ f.uci ]));
			nodes.push(row(f.title + unit, id, input, description));
		}

		if (unsupported.length)
			nodes.push(E('div', { 'class': 'cbi-section-descr' }, [
				_('The form cannot edit these options. Any stored values are preserved:'),
				E('ul', {}, unsupported.map((u) => E('li', {}, [ E('code', {}, [ u.label ]), ': ', u.reason ])))
			]));

		if (leftover.length)
			nodes.push(E('div', { 'class': 'alert-message warning' }, [
				_('Removed on save, because unravel won\'t start an instance with options its script can\'t take:'),
				' ',
				E('code', {}, [ leftover.join(', ') ])
			]));

		Object.assign(state, { kind: 'fields', fields: found, original: values, leftover });
		dom.content(state.container, nodes);
	},

	renderFreeform(section_id, path, error, values) {
		const state = this.state[section_id];
		const id = this.cbid(section_id) + '.freeform';
		const textarea = new ui.Textarea(freeformText(values), {
			id,
			rows: 6,
			monospace: true,
			optional: true,
			validate: (value) => validationError((s) => parseFreeform(s, values), value)
		});

		dom.content(state.container, [
			this.header(section_id, path),
			E('div', { 'class': 'alert-message warning' }, [
				_('Cannot read the options of %s:').format(path),
				E('pre', { 'style': 'white-space:pre-wrap; margin:.5em 0 0' }, [ error ])
			]),
			row(_('Options as text'), id, textarea.render(), [
				_('One option per line as name = value. Repeat a name to make a list. Use JSON quotes for a value that contains a line break. Tables are written as table_field.')
			])
		]);
		Object.assign(state, { kind: 'freeform', textarea, original: values, fields: null, leftover: [] });
	},

	widget(id, f, stored) {
		const node = f.node;
		const type = singleType(node);
		const hasDefault = node.default !== undefined;
		const options = {
			id,
			optional: true,
			placeholder: hasDefault ? show(node.default) : null,
			validate: (text) => validationError((s) => validateField(node, s), text)
		};

		if (f.list)
			return new ui.Textarea(asList(stored).map(quoteEntry).join('\n'), { ...options, rows: 3 });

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
				validate: options.validate
			});
			select.choices = choices;
			return select;
		}

		// A text input drops line breaks, which the next save would write.
		if (typeof value === 'string' && /[\r\n]/.test(value))
			return new ui.Textarea(value, Object.assign(options, { rows: value.split(/\r\n?|\n/).length }));
		return new ui.Textfield(value ?? '', options);
	},

	// A widget can normalize a boolean spelling or a line ending on display.
	// Carry the original UCI value through reload and save until it is edited.
	values(state) {
		if (state.kind === 'freeform')
			return parseFreeform(state.textarea.getValue(), state.original);
		const values = dict(state.original);
		for (const f of state.fields) {
			const text = f.widget.getValue();
			if (text === f.initial)
				continue;
			const value = f.list ? listValue(text) : text;
			if (value.length)
				values[f.uci] = value;
			else
				delete values[f.uci];
		}
		return values;
	},

	isValid(section_id) {
		return this.getValidationError(section_id) === '';
	},

	getValidationError(section_id) {
		const state = this.state[section_id];
		if (state?.kind === 'loading')
			return _('The script\'s options are still being read');
		if (state?.kind === 'freeform') {
			const valid = state.textarea.options.validate(state.textarea.getValue());
			return valid === true ? '' : valid;
		}
		for (const f of state?.fields ?? []) {
			const valid = f.widget.options.validate(f.widget.getValue());
			if (valid !== true)
				return '%s: %s'.format(f.label, valid);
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
		if (state?.kind !== 'fields' && state?.kind !== 'freeform')
			return;
		const values = this.values(state);
		for (const name of state.leftover ?? [])
			delete values[name];
		const target = this.section.resolveSection ? this.section.resolveSection(section_id) : section_id;
		if (target == null)
			return;
		const data = this.map.data;
		const current = scriptValues(data, target);
		for (const name of new Set([...Object.keys(state.baseline), ...Object.keys(values)])) {
			if (sameValue(values[name], state.baseline[name]) || sameValue(values[name], current[name]))
				continue;
			if (name in values)
				data.set('unravel', target, name, values[name]);
			else
				data.unset('unravel', target, name);
		}
		state.baseline = values;
	},

	remove() {}
});

return baseclass.extend({
	ScriptOptions,
	scriptPath,
	listScripts
});
