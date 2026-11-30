'use strict';
'require form';
'require rpc';
'require uci';
'require ui';
'require validation';
'require view';
'require unravel.common as common';
'require unravel.script as script';

// Unfiltered, unlike network.getDevices(), which hides names matching
// ^ifb\d+ and so also SQM's ifb4<wan> devices.
const callNetworkDevices = rpc.declare({
	object: 'luci-rpc',
	method: 'getNetworkDevices',
	expect: { '': {} }
});

function generalFields(s, devices) {
	const deviceNames = Object.keys(devices).filter((n) => n !== 'lo').sort();
	let o = s.taboption('general', form.Flag, 'enabled', _('Enabled'));
	o.default = '1';

	for (const { dir, title } of common.DIRECTIONS) {
		o = s.taboption('general', form.Value, dir + '_interface', _('%s interface').format(title),
			dir === 'download'
				? _('Device with the CAKE qdisc shaping downloads, usually the IFB (e.g. <code>ifb4wan</code>). <code>none</code> leaves this direction alone.')
				: _('Device with the CAKE qdisc shaping uploads, usually the WAN device. <code>none</code> leaves this direction alone.'));
		o.value('none', _('none (not controlled)'));
		for (const name of deviceNames)
			o.value(name);
		o.rmempty = false;
		if (dir === 'upload') {
			o.validate = function(section_id, value) {
				const other = this.section.formvalue(section_id, 'download_interface');
				if (value === 'none' && other === 'none')
					return _('At least one direction must be controlled');
				return true;
			};
		}

		o = s.taboption('general', form.Value, dir + '_base_kbits', _('%s base rate (kbit/s)').format(title),
			_('The rate you would set in SQM. The shaper can go above it when load and delay allow.'));
		o.datatype = 'ufloat';
		o.validate = function(section_id, value) {
			const iface = this.section.formvalue(section_id, dir + '_interface');
			if (iface !== 'none' && !(+value > 0))
				return _('Required while the direction is controlled');
			return true;
		};

		o = s.taboption('general', form.Value, dir + '_min_percent', _('%s minimum (%% of base)').format(title),
			_('Lowest rate the shaper is set to.'));
		o.datatype = 'range(1,100)';
		o.placeholder = '20';
		o.validate = function(section_id, value) {
			const iface = this.section.formvalue(section_id, dir + '_interface');
			const base = +this.section.formvalue(section_id, dir + '_base_kbits');
			const pct = (value == null || value === '') ? 20 : +value;
			if (iface !== 'none' && base > 0 && Math.floor(base * pct / 100) < 1)
				return _('The minimum rate rounds down to 0 kbit/s');
			return true;
		};

		o = s.taboption('general', form.Value, dir + '_max_percent', _('%s maximum (%% of base)').format(title),
			_('Highest rate any law may set. Empty means no maximum. The cake-autorate script law needs it.'));
		o.datatype = 'and(ufloat,min(100))';
		o.placeholder = _('no maximum');
	}

	// Read by unravel's ICMP and IRTT probes. measurement_fib exists too,
	// but only applies on FreeBSD.
	o = s.taboption('general', form.Value, 'measurement_bind_device', _('Bind probes to device'),
		_('Send this instance\'s probes out of this device only (SO_BINDTODEVICE). Useful with several WANs. Empty uses the routing table.'));
	o.value('', _('Not set'));
	for (const name of deviceNames)
		o.value(name);

	o = s.taboption('general', form.Value, 'measurement_mark', _('Probe firewall mark'),
		_('Set this mark (SO_MARK) on the probes, for policy routing such as mwan3 or pbr. Decimal.'));
	o.datatype = 'uinteger';
	o.validate = (section_id, v) =>
		(v == null || v === '' || +v <= 4294967295) ? true : _('Must fit in 32 bits');

	o = s.taboption('general', form.Flag, 'dry_run', _('Dry run'),
		_('Measure and decide without changing the shapers. Still needs the interfaces and CAKE qdiscs to exist.'));
	o.default = '0';
}

function ownedSection(parent, tab, sectionClass, type, title, description) {
	const o = parent.taboption(tab, form.SectionValue, '_' + type, sectionClass, type, title, description);
	const s = o.subsection;
	s.anonymous = true;
	s.addremove = sectionClass === form.GridSection;
	const owner = parent.section;
	s.filter = (section_id) => s.map.data.get('unravel', section_id, 'instance') === owner;

	return s;
}

// Give missing settings a form ID without adding anything to UCI.
function useSettingsDefaults(section, type, owner) {
	const missing = 'missing-' + type;
	const storedSections = section.cfgsections.bind(section);
	let ids;
	section.cfgsections = () => ids;
	section.load = function(...args) {
		const stored = storedSections();
		ids = stored.length ? stored : [ missing ];
		return form.TypedSection.prototype.load.apply(this, args);
	};
	section.resolveSection = (id) => id === missing ? storedSections()[0] : id;

	for (const option of section.children) {
		// ScriptOptions reads several UCI keys using its original form ID.
		if (option instanceof script.ScriptOptions)
			continue;
		const write = option.write;
		option.write = function(id, value) {
			const data = section.map.data;
			let target = section.resolveSection(id);
			if (value === this.default && (target == null || data.get('unravel', target, this.option) == null))
				return;
			if (target == null)
				target = common.addOwnedSection(type, owner, data);
			// The converter requires a selector even when only a SQMA field changed.
			if (type === 'law' && this.option !== 'type' && data.get('unravel', target, 'type') == null)
				data.set('unravel', target, 'type', 'sqma');
			return write.call(this, target, value);
		};
		const remove = option.remove;
		option.remove = function(id) {
			const target = section.resolveSection(id);
			if (target != null)
				return remove.call(this, target);
		};
	}
}

function flag(s, name, title, def, description) {
	const o = s.option(form.Flag, name, title, description);
	o.default = def;
	return o;
}

function value(s, name, title, placeholder, datatype, description) {
	const o = s.option(form.Value, name, title, description);
	o.placeholder = placeholder;
	if (datatype)
		o.datatype = datatype;
	return o;
}

// As unravel parses it: an IPv4 address for ICMP, a socket address for IRTT.
function validIPv4(address) {
	return validation.parseIPv4(address)?.join('.') === address;
}

function validEndpoint(protocol, value) {
	if (protocol !== 'irtt')
		return validIPv4(value) ? true : _('Expecting an IPv4 address');

	const match = /^(?:\[([0-9a-f:.]+)(?:%(\d+))?\]|([0-9.]+)):(\d+)$/i.exec(value);
	const invalid = _('Expecting an address and port, e.g. 192.0.2.10:2112 or [2001:db8::1]:2112');
	if (!match)
		return invalid;
	const [ , ipv6, scope, ipv4, port ] = match;
	if (ipv6) {
		// URL parses IPv6 literals, including embedded IPv4. SocketAddr accepts
		// a numeric scope ID as a separate unsigned 32-bit value.
		try { new URL('http://[' + ipv6 + ']'); }
		catch { return invalid; }
		if (scope != null && +scope > 0xffffffff)
			return invalid;
	}
	else if (!validIPv4(ipv4))
		return invalid;
	return +port >= 1 && +port <= 65535 ? true : _('Expecting a port from 1 to 65535');
}

function reflectorSection(instance, type, title, description) {
	const s = ownedSection(instance, 'reflectors', form.GridSection, type, title, description);
	s.sortable = true;
	s.nodescriptions = true;
	// Nested dialogs save to the same draft as the instance dialog.
	s.addModalOptions = (section) => {
		section.map.data = s.map.data;
	};
	s.handleAdd = function() {
		return this.map.save(null, true).then(() => {
			const section_id = common.addOwnedSection(type, instance.section, this.map.data);
			this.map.addedSection = section_id;
			return this.renderMoreOptionsModal(section_id);
		});
	};

	let o = s.option(form.ListValue, 'protocol', _('Protocol'),
		_('How the reflector is probed. Add a row for each protocol a host answers.'));
	for (const [ v, t ] of Object.entries(common.PROTOCOLS))
		o.value(v, t);
	o.rmempty = false;

	o = s.option(form.Value, 'endpoint', _('Endpoint'),
		_('An IPv4 address for ICMP. For IRTT, the address and port, e.g. <code>192.0.2.10:2112</code> or <code>[2001:db8::1]:2112</code>.'));
	o.rmempty = false;
	o.validate = function(section_id, v) {
		if (v == null || v === '')
			return true;
		return validEndpoint(this.section.formvalue(section_id, 'protocol'), v);
	};

	o = s.option(form.Value, 'authentication', _('IRTT HMAC key'),
		_('Leave empty for unauthenticated sessions.'));
	o.password = true;
	o.depends('protocol', 'irtt');
	o.modalonly = true;

	return s;
}

function instanceFields(instance, devices, scripts) {
	const name = instance.section;
	common.ignoreHiddenErrors(instance.map);

	let s, o;

	instance.tab('general', _('General'));
	instance.tab('law', _('Control law'));
	instance.tab('reflectors', _('Reflectors'));
	instance.tab('output', _('Output'));
	instance.tab('observability', _('Observability'));

	generalFields(instance, devices);
	s = ownedSection(instance, 'law', form.TypedSection, 'law', null,
		_('The control law decides the shaper rates from the delay and load measurements.'));
	common.addLawFields(s, scripts);
	useSettingsDefaults(s, 'law', name);

	// Reflector selection
	s = ownedSection(instance, 'reflectors', form.TypedSection, 'reflectors', _('Reflector selection'),
		_('How many reflectors are used and where they come from.'));

	o = s.option(form.DynamicList, 'files', _('Reflector pool files'),
		_('JSON files to load in addition to the reflectors below. Each holds an array of entries with <code>protocol</code>, <code>endpoint</code> and, for IRTT, an optional <code>authentication</code>.'));
	o.placeholder = '/etc/unravel/pool.json';
	o.datatype = 'string';
	// An earlier format stored `none` for "no files".
	o.cfgvalue = function(section_id) {
		const files = this.map.data.get('unravel', section_id, 'files');
		if (Array.isArray(files))
			return files;
		return files && files.trim() && files.trim() !== 'none' ? [ files ] : [];
	};
	o.validate = (section_id, v) =>
		(v == null || v === '' || v[0] === '/') ? true : _('Expecting an absolute path');

	value(s, 'num_reflectors', _('Active reflectors'), '5', 'range(1,255)',
		_('Reflectors whose measurements feed the law.')).default = '5';

	o = value(s, 'num_candidates', _('Candidates'), '3', 'uinteger',
		_('Reflectors probed in the background to replace failing ones. 0 keeps the startup set fixed and disables protocol fallback. Use at least 2 otherwise.'));
	o.default = '3';
	o.validate = (section_id, v) =>
		(v === '1') ? _('One candidate cannot switch protocols; use 0 or at least 2') : true;

	value(s, 'candidate_period', _('Candidate probe interval (s)'), '3', 'and(ufloat,min(0.001))',
		_('Seconds between probes of each candidate.')).default = '3';
	useSettingsDefaults(s, 'reflectors', name);

	// Output
	s = ownedSection(instance, 'output', form.TypedSection, 'output', null,
		_('Logging, and where CSV statistics and saved law state are written.'));

	o = s.option(form.ListValue, 'log_level', _('Log level'));
	for (const l of [ 'error', 'warn', 'info', 'debug', 'trace' ])
		o.value(l);
	o.default = 'info';

	flag(s, 'use_syslog', _('Log to syslog'), '1',
		_('Send output to the system log. Read by the init script.'));

	o = value(s, 'folder', _('Output folder'), '/tmp/unravel', 'string',
		_('Statistics and saved law state go under <code>&lt;folder&gt;/&lt;instance&gt;/</code>. Keep it on tmpfs: statistics are written every tick.'));
	o.default = '/tmp/unravel';
	o.validate = (section_id, v) =>
		(v == null || v === '' || v[0] === '/') ? true : _('Expecting an absolute path');

	flag(s, 'suppress_statistics', _('Disable CSV statistics'), '0');
	useSettingsDefaults(s, 'output', name);

	// Observability
	s = ownedSection(instance, 'observability', form.TypedSection, 'observability', null,
		_('Send metrics to a collector accepting InfluxDB line protocol.'));

	flag(s, 'enabled', _('Enabled'), '0');

	o = s.option(form.ListValue, 'protocol', _('Protocol'));
	o.value('udp', 'UDP');
	o.value('tcp', 'TCP');
	o.default = 'udp';

	o = value(s, 'host', _('Host'), '192.168.1.100', 'host');
	o.rmempty = false;

	o = value(s, 'port', _('Port'), '8089', 'port');
	o.default = '8089';
	o.validate = (section_id, v) => (v === '0') ? _('Must be greater than 0') : true;

	value(s, 'batch_size', _('Batch size'), '25', 'and(uinteger,min(1))').default = '25';

	value(s, 'batch_timeout_ms', _('Batch timeout (ms)'), '100', 'and(uinteger,min(1))').default = '100';

	value(s, 'host_tag', _('Host tag'), _('router hostname'), 'string',
		_('Value of the <code>host</code> tag on every metric.'));

	for (const [ name, title, def ] of [
		[ 'export_rate_metrics', _('Export shaper rates'), '1' ],
		[ 'export_events', _('Export events'), '1' ],
		[ 'export_ping_metrics', _('Export per-probe measurements'), '0' ],
		[ 'export_law_metrics', _('Export law metrics'), '0' ]
	])
		flag(s, name, title, def);

	// Disabling export hides its settings until it is enabled again.
	for (const field of s.children) {
		if (field.option !== 'enabled') {
			field.depends('enabled', '1');
			field.retain = true;
		}
	}

	useSettingsDefaults(s, 'observability', name);

	reflectorSection(instance, 'reflector', _('Reflectors'),
		_('This instance\'s reflectors, joined by the entries of its pool files. unravel picks the active ones and their replacements from these.'));

}

// LuCI saves the parent form when opening a nested editor. Keep those
// changes in memory until the instance dialog itself is saved.
function instanceDraft(owner) {
	const original = uci.sections('unravel').filter((section) =>
		section['.name'] === owner || section.instance === owner).map((section) => ({ ...section }));
	const rows = new Map(original.map((section) => [ section['.name'], { __proto__: null, ...section } ]));
	let next = 0;
	const draft = {
		load: () => Promise.resolve(),
		save: () => Promise.resolve(),
		resolveSID: (config, id) => id,
		sections: (config, type) => Array.from(rows.values())
			.filter((section) => type == null || section['.type'] === type)
			.sort((a, b) => a['.index'] - b['.index']),
		get(config, id, name) {
			const section = rows.get(id);
			return name == null ? section : section?.[name];
		},
		set(config, id, name, value) {
			const section = rows.get(id);
			if (value == null)
				delete section[name];
			else
				section[name] = value;
		},
		unset(config, id, name) {
			this.set(config, id, name, null);
		},
		add(config, type) {
			const id = 'draft-' + next++;
			const last = this.sections(config).at(-1);
			rows.set(id, {
				__proto__: null,
				'.name': id, '.type': type, '.anonymous': true, '.index': (last?.['.index'] ?? 0) + 1
			});
			return id;
		},
		remove: (config, id) => rows.delete(id)
	};
	let reordered = false;
	draft.move = function(config, source, reference, after) {
		if (source === reference)
			return false;
		const sections = this.sections(config);
		const item = sections.find((section) => section['.name'] === source);
		const remaining = sections.filter((section) => section !== item);
		const index = remaining.findIndex((section) => section['.name'] === reference);
		if (!item || (reference != null && index < 0))
			return false;
		remaining.splice(reference == null ? remaining.length : index + Number(!!after), 0, item);
		remaining.forEach((section, i) => { section['.index'] = i; });
		reordered = true;
		return true;
	};

	// LuCI may retry Save after an RPC failure. Reuse the allocated UCI IDs.
	const added = new Map();
	async function save() {
		const before = new Map(original.map((section) => [ section['.name'], section ]));
		for (const [ id ] of before)
			if (!draft.get('unravel', id))
				uci.remove('unravel', id);

		const reflectors = [];
		for (const section of draft.sections('unravel')) {
			const id = section['.name'];
			const previous = before.get(id) ?? {};
			const target = before.has(id) ? id : (added.get(id) ?? uci.add('unravel', section['.type']));
			if (!before.has(id))
				added.set(id, target);
			for (const name of new Set([...Object.keys(previous), ...Object.keys(section)])) {
				if (name[0] !== '.' && JSON.stringify(previous[name]) !== JSON.stringify(section[name]))
					uci.set('unravel', target, name, section[name]);
			}
			if (section['.type'] === 'reflector')
				reflectors.push(target);
		}
		if (reordered)
			for (let i = 1; i < reflectors.length; i++)
				uci.move('unravel', reflectors[i], reflectors[i - 1], true);

		return uci.save();
	}

	return { draft, save };
}

return view.extend({
	load() {
		return Promise.all([
			L.resolveDefault(callNetworkDevices(), {}),
			script.listScripts(),
			uci.load('unravel')
		]);
	},

	render([ devices, scripts ]) {
		const m = common.ignoreHiddenErrors(new form.Map('unravel', _('unRAVEL instances'),
			_('Each instance controls the CAKE shapers of one WAN and runs as its own process.')));
		const s = m.section(form.GridSection, 'instance', _('Instances'));
		s.anonymous = false;
		s.addremove = true;
		s.nodescriptions = true;
		s.addbtntitle = _('Add instance…');
		s.filter = (section_id) => !uci.get('unravel', section_id, '.anonymous');
		s.handleAdd = function(ev, section_id) {
			const valid = common.validateNewName(section_id);
			if (valid !== true) {
				ui.addTimeLimitedNotification(null, E('p', valid), 5000, 'warning');
				return Promise.resolve();
			}
			return form.GridSection.prototype.handleAdd.call(this, ev, section_id);
		};
		s.handleRemove = function(section_id) {
			return this.map.save(() => {
				common.removeOwnedSections(section_id);
				uci.remove('unravel', section_id);
			}, true);
		};
		s.modaltitle = (section_id) => _('unRAVEL instance: %s').format(section_id);
		s.addModalOptions = (section) => {
			const { draft, save } = instanceDraft(section.section);
			section.map.data = draft;
			section.map.saveInstance = save;
			instanceFields(section, devices, scripts);
		};
		s.handleModalSave = function(modal, ev) {
			if (this.getPreviousModalMap())
				return form.GridSection.prototype.handleModalSave.call(this, modal, ev);
			const saveDraft = modal.data.save;
			modal.data.save = modal.saveInstance;
			return form.GridSection.prototype.handleModalSave.call(this, modal, ev)
				.finally(() => { modal.data.save = saveDraft; });
		};
		s.handleModalCancel = function(modal, ev, isSaving) {
			// LuCI keeps the outer footer when it opens a reflector dialog.
			if (!isSaving && this.getPreviousModalMap() && modal.addedSection != null) {
				modal.data.remove('unravel', modal.addedSection);
				delete modal.addedSection;
			}
			return form.GridSection.prototype.handleModalCancel.call(this, modal, ev, isSaving);
		};

		let o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.default = '1';
		o.modalonly = false;

		for (const { dir, title } of common.DIRECTIONS) {
			o = s.option(form.DummyValue, '_' + dir, title);
			o.modalonly = false;
			o.textvalue = (section_id) => {
				const iface = uci.get('unravel', section_id, dir + '_interface');
				if (!iface || iface === 'none')
					return E('em', _('not controlled'));
				return '%s · %s'.format(iface,
					common.formatKbits(+uci.get('unravel', section_id, dir + '_base_kbits')));
			};
		}

		o = s.option(form.DummyValue, '_law', _('Law'));
		o.modalonly = false;
		o.textvalue = (section_id) => common.lawTitle(common.ownedSections('law', section_id)[0]);

		return m.render().then((node) => E([], [ common.legacyWarning(), node ]));
	}
});
