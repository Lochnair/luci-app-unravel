'use strict';
'require baseclass';
'require dom';
'require form';
'require uci';
'require ui';
'require unravel.script as script';

// Every section of these types belongs to exactly one instance.
// bootstrap_reflector is gone from unravel, but an instance's leftover
// sections are still removed with it.
const OWNED_TYPES = [ 'law', 'reflectors', 'output', 'observability', 'reflector', 'bootstrap_reflector' ];

function ownedSections(type, instance) {
	return uci.sections('unravel', type).filter((s) => s.instance === instance);
}

function addOwnedSection(type, instance) {
	const section_id = uci.add('unravel', type);
	uci.set('unravel', section_id, 'instance', instance);
	return section_id;
}

function removeOwnedSections(instance) {
	for (const type of OWNED_TYPES)
		for (const s of ownedSections(type, instance))
			uci.remove('unravel', s['.name']);
}

// Defaults and ranges follow SqmaSettings in unravel's src/law/sqma.rs.
const LAWS = {
	sqma: {
		title: _('SQMA'),
		fields: [
			{ name: 'download_delay_ms', title: _('Download delay threshold'), unit: 'ms',
			  default: '15', datatype: 'ufloat',
			  description: _('Delay above baseline at which the download rate is cut.') },
			{ name: 'upload_delay_ms', title: _('Upload delay threshold'), unit: 'ms',
			  default: '15', datatype: 'ufloat',
			  description: _('Delay above baseline at which the upload rate is cut.') },
			{ name: 'high_load_level', title: _('High load level'),
			  default: '0.8', datatype: 'ufloat',
			  description: _('Fraction of the current rate in use above which the link counts as loaded, and the rate may be raised.') },
			{ name: 'tick_interval', title: _('Tick interval'), unit: 's',
			  default: '0.5', datatype: 'and(ufloat,min(0.001))',
			  description: _('How often reflectors are probed and traffic is sampled.') },
			{ name: 'min_change_interval', title: _('Minimum change interval'), unit: 's',
			  default: '0.5', datatype: 'and(ufloat,min(0.001))',
			  description: _('Shortest time between two rate changes.') },
			{ name: 'speed_hist_size', title: _('Speed history size'),
			  default: '100', datatype: 'and(uinteger,min(1))',
			  description: _('Number of known-good rates remembered per direction.') },
			{ name: 'low_load_level', title: _('Low load level'),
			  default: '0.3', datatype: 'range(0,1)',
			  description: _('Load at or below which the cut floor and idle recovery act.') },
			{ name: 'low_load_cut_floor', title: _('Low load cut floor'),
			  default: '0', datatype: 'and(ufloat,max(0.999999))',
			  description: _('At low load, a single cut never takes the rate below this fraction of the current rate. 0 turns it off.') },
			{ name: 'idle_recovery_percent', title: _('Idle recovery'), unit: '%',
			  default: '0', datatype: 'range(0,100)',
			  description: _('At low load and delay below the threshold, step the rate towards the median known-good rate by this percentage of the base rate per change. 0 turns it off.') },
			{ name: 'save_history', title: _('Keep history across restarts'), flag: true,
			  default: '0',
			  description: _('Save the known-good rates in the output folder and read them back at startup if they are under 6 hours old.') }
		]
	},
	script: {
		title: _('Script'),
		fields: [
			{ name: 'path', title: _('Script'), required: true,
			  validate: (v) => (v == null || v === '' || script.scriptPath(v))
				? true : _('Expecting an absolute path to a .lua file'),
			  description: _('Lua script implementing the law. Its options are read from the script itself.') }
		]
	}
};

function validateNewName(name) {
	if (name == null || name === '')
		return _('Expecting: %s').format(_('non-empty value'));

	if (!/^[A-Za-z0-9_]+$/.test(name))
		return _('Use only letters, digits and underscores');

	if (uci.get('unravel', name) != null)
		return _('A section called "%s" already exists').format(name);

	return true;
}

// `scripts` are offered as paths for the script law.
function addLawFields(s, scripts) {
	let o = s.option(form.ListValue, 'type', _('Law'));
	for (const name in LAWS)
		o.value(name, LAWS[name].title);
	o.default = 'sqma';
	o.rmempty = false;
	// A law's options mean nothing to another law. The script options
	// field removes the options its script doesn't declare.
	o.write = function(section_id, value) {
		const section = uci.get('unravel', section_id);
		if ((section.type ?? 'sqma') !== value) {
			const fields = LAWS[value].fields.map((f) => f.name);
			for (const key of Object.keys(section))
				if (key[0] !== '.' && key !== 'instance' && key !== 'type' && !fields.includes(key))
					uci.unset('unravel', section_id, key);
		}
		return form.ListValue.prototype.write.call(this, section_id, value);
	};

	for (const law in LAWS) {
		for (const f of LAWS[law].fields) {
			if (f.flag) {
				o = s.option(form.Flag, f.name, f.title);
				o.default = f.default;
			}
			else {
				o = s.option(form.Value, f.name, f.unit ? '%s (%s)'.format(f.title, f.unit) : f.title);
				o.placeholder = f.placeholder ?? f.default;
				if (f.datatype)
					o.datatype = f.datatype;
				if (f.validate)
					o.validate = (section_id, value) => f.validate(value);
				o.rmempty = !f.required;
			}
			o.description = f.description;
			o.depends('type', law);
			o.retain = true;
		}
	}

	const path = s.children.find((c) => c.option === 'path' && c.deps.some((d) => d.type === 'script'));
	for (const p of scripts ?? [])
		path.value(p);

	const options = s.option(script.ScriptOptions, '_script');
	options.depends('type', 'script');
	// Only the script options are replaced; nothing is staged.
	path.onchange = (ev, section_id, value) => options.reload(section_id, value);
}

// The section types unravel's OpenWrt converter reads. Any other type, or
// a section that names no instance, stops every instance from starting.
const SECTION_TYPES = [ 'instance', 'law', 'reflectors', 'reflector', 'output', 'observability' ];
const OLD_OPTIONS = {
	reflector: [ 'host', 'protocols', 'country', 'irtt_port', 'irtt_hmac' ],
	reflectors: [ 'countries' ]
};
const MIGRATION_URL = 'https://github.com/Lochnair/unravel/blob/master/MIGRATION.md';

// What in the unravel configuration the current unravel rejects.
function legacyProblems() {
	const problems = [];
	const instances = uci.sections('unravel', 'instance')
		.filter((s) => !s['.anonymous']).map((s) => s['.name']);
	for (const s of uci.sections('unravel')) {
		const name = s['.name'], type = s['.type'];
		const old = (OLD_OPTIONS[type] ?? []).filter((o) => o in s);
		if (!SECTION_TYPES.includes(type))
			problems.push(_('%s: section type "%s" is no longer read').format(name, type));
		else if (type === 'instance' && s['.anonymous'])
			problems.push(_('%s: instance sections need a name').format(name));
		else if (type !== 'instance' && !instances.includes(s.instance))
			problems.push(_('%s: belongs to no named instance').format(name));
		else if (old.length)
			problems.push(_('%s: old options %s').format(name, old.join(', ')));
		else if (type === 'reflector' && (s.protocol == null || s.endpoint == null))
			problems.push(_('%s: a reflector needs a protocol and an endpoint').format(name));
	}
	return problems;
}

function legacyWarning() {
	const problems = legacyProblems();
	if (!problems.length)
		return E([]);
	return E('div', { 'class': 'alert-message warning' }, [
		E('p', {}, [
			_('unravel won\'t start any instance until these are fixed. The migration notes say how: '),
			E('a', { 'href': MIGRATION_URL, 'target': '_blank', 'rel': 'noreferrer' }, [ 'MIGRATION.md' ])
		]),
		E('ul', {}, problems.map((p) => E('li', {}, [ p ])))
	]);
}

function lawTitle(section) {
	const law = section?.type ?? 'sqma';
	if (law === 'script' && section.path)
		return '%s (%s)'.format(LAWS.script.title, section.path.replace(/^.*\//, ''));
	return LAWS[law]?.title ?? law;
}

// LuCI counts the invalid inputs of fields hidden by their dependencies in
// a tab's error count, though saving skips hidden fields: enabling
// observability and disabling it again left the empty host counted. Hidden
// fields drop their invalid mark, and are validated again when shown.
function ignoreHiddenErrors(m) {
	const cleared = new Set();
	m.checkDepends = function(ev, n) {
		form.Map.prototype.checkDepends.call(this, ev, n);
		if (n != null || !this.root)
			return;
		for (const field of this.root.querySelectorAll('[data-field]')) {
			const cbid = field.getAttribute('data-field');
			if (field.closest('.hidden')) {
				const invalid = field.querySelectorAll('.cbi-input-invalid');
				invalid.forEach((e) => e.classList.remove('cbi-input-invalid'));
				if (invalid.length)
					cleared.add(cbid);
			}
			else if (cleared.delete(cbid)) {
				const option = dom.findClassInstance(field);
				option?.triggerValidation?.(cbid.split('.')[2]);
			}
		}
		ui.tabs.updateTabs(ev, this.root);
	};
	return m;
}

function formatKbits(kbits) {
	if (kbits == null || isNaN(kbits))
		return '-';
	if (kbits >= 1000000)
		return '%.2f Gbit/s'.format(kbits / 1000000);
	if (kbits >= 1000)
		return '%.1f Mbit/s'.format(kbits / 1000);
	return '%d kbit/s'.format(kbits);
}

return baseclass.extend({
	LAWS,
	ownedSections,
	addOwnedSection,
	removeOwnedSections,
	validateNewName,
	addLawFields,
	legacyWarning,
	lawTitle,
	ignoreHiddenErrors,
	formatKbits
});
