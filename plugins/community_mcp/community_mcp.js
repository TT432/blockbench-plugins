(function () {
	'use strict';

	const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
	const tools = new Map();
	const actionId = 'community_mcp_settings';
	const tokenKey = 'community_mcp.token';
	const portKey = 'community_mcp.port';
	const instance = Symbol.for('community_mcp.instance');
	let action, dialog, service, port, timer;
	let disabled = false;
	const sockets = new Set();

	// 工具描述和运行时校验共用同一份 schema。只接受显式声明的字段。
	const str = (maxLength = 96) => ({type: 'string', minLength: 1, maxLength});
	const num = (minimum, maximum, type = 'number') => ({type, minimum, maximum});
	const choice = (...values) => ({type: 'string', enum: values});
	const array = (items, minItems, maxItems) => ({type: 'array', items, minItems, maxItems});
	const obj = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
	const vec = array(num(-4096, 4096), 3, 3);
	const id = str(64);
	const name = str();
	const color = num(0, 7, 'integer');
	const parent = {...id, description: 'Parent group UUID. Omit for root.'};
	const page = {offset: num(0, 1000000, 'integer'), limit: num(1, 200, 'integer')};

	function check(test, message) {
		if (!test) throw new Error(message);
	}
	function validate(schema, value, path = 'arguments') {
		const error = 'Invalid ' + path;
		switch (schema.type) {
			case 'object':
				check(value && typeof value === 'object' && !Array.isArray(value), error);
				for (const key of schema.required) check(Object.hasOwn(value, key), 'Missing ' + path + '.' + key);
				for (const [key, item] of Object.entries(value)) {
					check(Object.hasOwn(schema.properties, key), error + ' (unexpected field)');
					validate(schema.properties[key], item, path + '.' + key);
				}
				break;
			case 'array':
				check(Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems, error);
				value.forEach((item, i) => validate(schema.items, item, path + '[' + i + ']'));
				break;
			case 'string':
				check(typeof value === 'string' && value.trim() && !/[\x00-\x1f<>]/.test(value), error);
				if (schema.maxLength) check(value.length <= schema.maxLength, error);
				if (schema.enum) check(schema.enum.includes(value), error);
				if (schema.pattern) check(new RegExp(schema.pattern).test(value), error);
				break;
			case 'boolean':
				check(typeof value === 'boolean', error);
				break;
			case 'integer':
				check(Number.isInteger(value), error);
				// fall through
			case 'number':
				check(Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum, error);
				break;
			default: throw new Error('Unknown input type');
		}
	}
	function tool(name, description, inputSchema, write, run) {
		const annotations = {readOnlyHint: !write, openWorldHint: false};
		tools.set(name, {spec: {name, description, inputSchema, annotations}, write, run});
	}
	function find(items, uuid) {
		const item = items.find(item => item.uuid === uuid);
		check(item, 'Unknown UUID. Refresh the project and list its contents again.');
		return item;
	}
	function describe(item) {
		return {uuid: item.uuid, name: item.name};
	}
	function node(item) {
		const info = {...describe(item), type: item.type, parent: item.parent?.uuid || null,
			origin: item.origin, rotation: item.rotation, visibility: item.visibility};
		if (item instanceof Cube) Object.assign(info, {from: item.from, to: item.to, color: item.color,
			box_uv: item.box_uv, uv_offset: item.uv_offset, inflate: item.inflate});
		return info;
	}
	function slice(items, {offset = 0, limit = 100}, detail) {
		return {total: items.length, offset, items: items.slice(offset, offset + limit).map(detail)};
	}
	function edit(label, aspects, change) {
		Undo.initEdit(aspects);
		try {
			const result = change(aspects);
			Canvas.updateAll();
			Undo.finishEdit('MCP · ' + label, aspects);
			return result;
		} catch (err) {
			Undo.cancelEdit(true);
			throw err;
		}
	}
	function projectInfo() {
		if (!Project) return {open: false};
		return {open: true, ...describe(Project), format: Format.id, mode: Mode.selected?.id,
			texture_size: [Project.texture_width, Project.texture_height], groups: Group.all.length,
			elements: Outliner.elements.length, textures: Texture.all.length, animations: Animator.animations.length,
			selected: Outliner.selected.map(item => item.uuid).slice(0, 200)};
	}

	tool('get_project', 'Inspect the active project, format, counts and selection.', obj({}), false, projectInfo);
	tool('list_elements', 'List groups and elements with UUIDs, hierarchy and transforms.',
		obj({...page, type: choice('group', 'cube', 'all')}), false, args => {
			const items = args.type === 'group' ? Group.all : args.type === 'cube' ? Cube.all : [...Group.all, ...Outliner.elements];
			return slice(items, args, node);
		});
	tool('get_cube', 'Inspect one cube including face UV rectangles and texture UUIDs.', obj({uuid: id}, ['uuid']), false, args => {
		const cube = find(Cube.all, args.uuid);
		const faces = {};
		for (const [side, face] of Object.entries(cube.faces)) {
			faces[side] = {uv: face.uv, rotation: face.rotation, texture: face.getTexture()?.uuid || null};
		}
		return {...node(cube), faces};
	});
	tool('create_project', 'Open an empty model in a new tab. Existing tabs stay open.',
		obj({name, format: choice('free', 'bedrock', 'java_block', 'modded_entity')}, ['name']), true,
		({name, format = 'free'}) => {
			check(Formats[format], 'Format unavailable');
			check(newProject(Formats[format]), 'Cannot create project');
			Project.name = name;
			return projectInfo();
		});
	tool('create_group', 'Create a group or bone. Coordinates are in model units.',
		obj({name, parent, origin: vec, rotation: vec}, ['name']), true, args => {
			const target = args.parent ? find(Group.all, args.parent) : 'root';
			return edit('新建组', {outliner: true, groups: []}, aspects => {
				const group = new Group({name: args.name, origin: args.origin, rotation: args.rotation});
				aspects.groups.push(group);
				group.addTo(target).init();
				group.createUniqueName();
				return node(group);
			});
		});

	const shape = {name, from: vec, to: vec, origin: vec, rotation: vec, color,
		inflate: num(-64, 64), uv_offset: array(num(0, 8192), 2, 2)};
	function checkBounds({from, to}) {
		check(from.every((n, i) => n <= to[i]), 'Each from coordinate must be <= to.');
	}
	tool('create_cubes', 'Create 1–128 cubes in one undo step. Use absolute from/to corners, rotation in degrees.',
		obj({parent, cubes: array(obj(shape, ['name', 'from', 'to']), 1, 128)}, ['cubes']), true, args => {
			const target = args.parent ? find(Group.all, args.parent) : 'root';
			args.cubes.forEach(checkBounds);
			return edit('批量新建立方体', {outliner: true, elements: []}, aspects => args.cubes.map(data => {
				const cube = new Cube(data);
				aspects.elements.push(cube);
				cube.addTo(target).init();
				if (!cube.box_uv) cube.mapAutoUV();
				return node(cube);
			}));
		});
	tool('update_cube', 'Change specified cube properties. Preserve unspecified properties and existing face UVs.',
		obj({uuid: id, ...shape}, ['uuid']), true, ({uuid, ...changes}) => {
			const cube = find(Cube.all, uuid);
			check(Object.keys(changes).length, 'Supply a property to change.');
			checkBounds({from: changes.from || cube.from, to: changes.to || cube.to});
			return edit('编辑立方体', {elements: [cube]}, () => {
				const current = find(Cube.all, uuid);
				current.extend(changes);
				return node(current);
			});
		});
	tool('update_group', 'Rename or change the origin or rotation of a group.',
		obj({uuid: id, name, origin: vec, rotation: vec}, ['uuid']), true, ({uuid, ...changes}) => {
			check(Object.keys(changes).length, 'Supply a property to change.');
			return edit('编辑组', {groups: [find(Group.all, uuid)], outliner: true}, () => {
				const group = find(Group.all, uuid);
				group.extend(changes);
				if (changes.name) group.createUniqueName();
				return node(group);
			});
		});

	tool('list_textures', 'List texture names, IDs and pixel dimensions.', obj(page), false,
		args => slice(Texture.all, args, t => ({...describe(t), width: t.width, height: t.height})));
	const hex = {...str(7), pattern: '^#[0-9A-Fa-f]{6}$'};
	const size = num(1, 512, 'integer');
	const pos = num(0, 511, 'integer');
	tool('create_texture', 'Create a pixel texture with a solid background and optional colored rectangles. Coordinates start at top left.',
		obj({name, width: size, height: size, background: hex, rectangles: array(
			obj({x: pos, y: pos, width: size, height: size, color: hex}, ['x', 'y', 'width', 'height', 'color']), 0, 512)
		}, ['name', 'width', 'height', 'background']), true,
		({name, width, height, background, rectangles = []}) => {
			const canvas = document.createElement('canvas');
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext('2d');
			ctx.fillStyle = background;
			ctx.fillRect(0, 0, width, height);
			for (const rect of rectangles) {
				check(rect.x + rect.width <= width && rect.y + rect.height <= height, 'Rectangle outside texture');
				ctx.fillStyle = rect.color;
				ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
			}
			return edit('新建纹理', {textures: []}, aspects => {
				const texture = new Texture({name});
				aspects.textures.push(texture);
				texture.fromDataURL(canvas.toDataURL('image/png')).add(false);
				return describe(texture);
			});
		});
	tool('apply_texture', 'Apply a project texture to all faces of one or more cubes.',
		obj({texture: id, cubes: array(id, 1, 128)}, ['texture', 'cubes']), true, ({texture, cubes}) => {
			const target = find(Texture.all, texture);
			const ids = [...new Set(cubes)];
			return edit('应用纹理', {elements: ids.map(uuid => find(Cube.all, uuid))}, () => {
				for (const uuid of ids) find(Cube.all, uuid).applyTexture(target, true);
				return {updated: ids.length};
			});
		});
	tool('set_face_uv', 'Set [u1,v1,u2,v2] in UV units on one face of a per-face UV cube.',
		obj({uuid: id, face: choice('north', 'south', 'east', 'west', 'up', 'down'),
			uv: array(num(-8192, 8192), 4, 4)}, ['uuid', 'face', 'uv']), true, ({uuid, face, uv}) => {
			const cube = find(Cube.all, uuid);
			check(!cube.box_uv, 'For box UV use update_cube with uv_offset.');
			return edit('调整面 UV', {elements: [cube]}, () => {
				const current = find(Cube.all, uuid);
				current.autouv = 0;
				current.faces[face].uv.splice(0, 4, ...uv);
				return {uuid, face, uv};
			});
		});
	tool('list_animations', 'List animation IDs, durations in seconds and loop modes.', obj(page), false,
		args => slice(Animator.animations, args, a => ({...describe(a), length: a.length, loop: a.loop})));

	const channel = choice('position', 'rotation', 'scale');
	const time = num(0, 3600);
	const frame = obj({group: id, channel, time, value: vec, interpolation: choice('linear', 'step', 'catmullrom')},
		['group', 'channel', 'time', 'value']);
	tool('create_animation', 'Create a bone animation with numeric XYZ keyframes. Use seconds and degrees. Group must be a bone UUID.',
		obj({name, length: num(0.01, 3600), loop: choice('once', 'loop', 'hold'), frames: array(frame, 1, 512)},
			['name', 'length', 'frames']), true, ({name, length, loop = 'once', frames}) => {
			check(Format.animation_mode, 'This format does not support animation.');
			const animation = new BBAnimation({name, length, loop});
			const times = new Set();
			for (const f of frames) {
				const key = [f.group, f.channel, f.time].join('/');
				check(f.time <= length && !times.has(key), 'Duplicate or out-of-range keyframe');
				times.add(key);
				const track = animation.getBoneAnimator(find(Group.all, f.group));
				check(track && Array.isArray(track[f.channel]), 'Unsupported bone or channel');
				const [x, y, z] = f.value;
				track.addKeyframe({channel: f.channel, time: f.time, interpolation: f.interpolation || 'linear',
					data_points: [{x, y, z}]});
			}
			return edit('新建动画', {animations: []}, aspects => {
				aspects.animations.push(animation);
				animation.add(false);
				return {...describe(animation), frames: frames.length};
			});
		});
	tool('get_keyframes', 'Read one group channel of an animation by UUID, sorted by time.',
		obj({animation: id, group: id, channel, ...page}, ['animation', 'group', 'channel']), false, args => {
			const anim = find(Animator.animations, args.animation);
			const group = find(Group.all, args.group);
			const frames = anim.animators[group.uuid]?.[args.channel] || [];
			return slice([...frames].sort((a, b) => a.time - b.time), args, f => ({
				time: f.time, interpolation: f.interpolation, values: f.data_points.map(p => [p.x, p.y, p.z])
			}));
		});
	tool('capture_preview', 'Return a PNG of the active 3D viewport for visual inspection.', obj({}), false, () => {
		check(Preview.selected, 'Select a preview first.');
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('Preview timed out')), 5000);
			Preview.selected.screenshot({width: 640, height: 480, crop: false}, url => {
				clearTimeout(timer);
				if (!url?.startsWith('data:image/png;base64,')) return reject(new Error('Preview unavailable'));
				resolve({type: 'image', mimeType: 'image/png', data: url.split(',')[1]});
			});
		});
	});

	// Panel operations use Community's own recorder. Only accept references to local
	// steps, never paths, scripts, form data or client-supplied action sequences.
	const macroIndex = num(0, 1000000, 'integer');
	const macroProject = {...id, description: 'Active project UUID from get_project.'};
	const macroRevision = {...str(64), description: 'Revision returned by inspect_macro. Refresh after changes.'};
	const macroSource = {index: {...macroIndex, description: 'Zero-based library index. Omit for the panel.'}};
	const macroActions = ['select_all', 'unselect_all', 'toggle_visibility', 'create_texture', 'mirror_group_sides'];
	let macroJob, macroSequence = Date.now();

	function recorder() {
		const r = window.MacroRecorder;
		check(r && typeof r.play === 'function' && Array.isArray(r.steps), 'Community MacroRecorder unavailable.');
		check(Settings.get('community_macro_recorder'), 'Enable Macro Recording in Community settings.');
		return r;
	}
	function macroLibrary(r) {
		check(Settings.get('community_macro_library') && Array.isArray(r.library), 'Enable the Community macro library.');
		return r.library;
	}
	function macroBusy() {
		return macroJob?.status === 'running' || macroJob?.status === 'stopping';
	}
	function idleRecorder(project) {
		const r = recorder();
		check(Project?.uuid === project, 'Active tab changed. Refresh get_project.');
		check(!r.recording && !r.playing && !macroBusy(), 'Stop the current recording or playback first.');
		return r;
	}
	function macroName(value) {
		return String(value || 'macro').split(/[\\/]/).pop().slice(0, 160);
	}
	function macroState() {
		const r = window.MacroRecorder;
		const available = !!r && typeof r.play === 'function' && Array.isArray(r.steps);
		const enabled = available && !!Settings.get('community_macro_recorder');
		const state = {available, enabled, library_enabled: enabled && !!Settings.get('community_macro_library'),
			project: Project?.uuid || null, last_run: macroJob ? {...macroJob} : null};
		if (!enabled) return state;
		return {...state, name: macroName(r.macro_name), recording: !!r.recording, playing: !!r.playing,
			step: r.step_index, steps: r.steps.length, can_undo: !!r.panel_history?.length,
			library_size: state.library_enabled ? r.library?.length : 0, log_count: r.log?.length || 0};
	}
	function macroData(r, {index, revision}) {
		const entry = index === undefined ? {name: r.macro_name, steps: r.steps} : macroLibrary(r)[index];
		check(Array.isArray(entry?.steps), 'Unknown macro. List macros again.');
		const digest = require('crypto').createHash('sha256').update(JSON.stringify([entry.name, entry.steps])).digest('hex');
		if (revision !== undefined) check(digest === revision, 'Macro changed. Inspect it again.');
		return {name: macroName(entry.name), revision: digest, steps: entry.steps};
	}
	function macroStepIssue(step) {
		if (!step || step.path || step.component_state || (step.value !== undefined && typeof step.value !== 'boolean')) return 'Unsupported or file-producing step';
		if (step.type !== 'action' && (step.form || step.dialog_id)) return 'Unexpected form';
		if (step.type === 'mode') return ['edit', 'paint', 'animate'].includes(step.id) && Modes.options[step.id] ? null : 'Unsupported mode';
		if (step.type === 'texture_delete') return Array.isArray(step.textures) && step.textures.length &&
			step.textures.length <= 32 && step.textures.every(t => typeof t === 'string' && t.length > 0 && t.length <= 160 && !/[\\/]/.test(t)) ? null : 'Invalid texture deletion';
		if (step.type !== 'action' || !macroActions.includes(step.id)) return 'Unsupported action';
		if (!BarItems[step.id]) return 'Action unavailable';
		const dialogId = {create_texture: 'add_bitmap', mirror_group_sides: 'mirror_group_sides'}[step.id];
		if (dialogId ? step.dialog_id !== dialogId || !step.form || typeof step.form !== 'object' || Array.isArray(step.form) : step.form || step.dialog_id) return 'Unexpected or missing recorded form';
		return null;
	}
	function needsNames(step) {
		return !step.selection?.all && !!(step.selection?.groups?.length || step.selection?.elements?.length);
	}
	tool('get_macro_state', 'Inspect recording, native playback and latest MCP run. Poll after play_macro; never retry a running job.', obj({}), false, macroState);
	tool('list_macros', 'List the local Community macro library. Indices are zero-based. No file paths.',
		obj(page), false, args => {
			const library = macroLibrary(recorder());
			return slice(library, args, (entry, i) => ({index: (args.offset || 0) + i, name: macroName(entry.name), steps: entry.steps.length}));
		});
	tool('inspect_macro', 'Review a panel or library macro before running. Reports step types, named selections, blocked steps and delete targets without exposing forms or paths.',
		obj({...macroSource, ...page}), false, args => {
			const {name, revision, steps} = macroData(recorder(), args);
			return {name, revision, ...slice(steps, args, (step, i) => ({
				index: (args.offset || 0) + i, type: macroName(step?.type || 'unknown'), action: step?.id ? macroName(step.id) : null, blocked: macroStepIssue(step),
				selection: step?.selection?.all ? 'all' : step && needsNames(step) ? 'named' : 'none',
				...(step?.type === 'texture_delete' && Array.isArray(step.textures) ?
					{delete_textures: step.textures.slice(0, 32).map(macroName), delete_count: step.textures.length} : {})
			}))};
		});
	tool('select_macro', 'Load a library entry into the panel, preserving the previous steps in panel undo. Does not play.',
		obj({project: macroProject, index: macroIndex, revision: macroRevision}, ['project', 'index', 'revision']), true, args => {
			const r = idleRecorder(args.project);
			macroData(r, args);
			r.selectLibrary(args.index);
			return macroState();
		});
	tool('record_macro', 'Start appending native UI actions or stop recording. Direct MCP model edits are not toolbar actions.',
		obj({project: macroProject, operation: choice('start', 'stop')}, ['project', 'operation']), true, args => {
			const r = recorder();
			check(Project?.uuid === args.project, 'Active tab changed.');
			if (args.operation === 'start') {
				idleRecorder(args.project).start();
				check(r.recording, 'Recording did not start.');
			} else {
				check(r.recording, 'Not recording.');
				r.stop();
			}
			return macroState();
		});
	tool('record_macro_action', 'While recording, trigger one supported native toolbar action. Complete any form in Community.',
		obj({project: macroProject, action: choice(...macroActions)}, ['project', 'action']), true, args => {
			const r = recorder();
			check(Project?.uuid === args.project && r.recording && !r.playing, 'Start recording on this project first.');
			const item = BarItems[args.action];
			check(item && Condition(item.condition), 'Action unavailable in the current mode.');
			const count = r.steps.length;
			item.trigger();
			return {...macroState(), appended: r.steps.length - count, dialog_open: !!Dialog.open};
		});
	tool('edit_macro_steps', 'Edit the panel only. Move up/down or remove by zero-based step, clear, or undo a panel change. Does not edit the saved macro.',
		obj({project: macroProject, revision: macroRevision, operation: choice('up', 'down', 'remove', 'clear', 'undo'), step: macroIndex},
			['project', 'revision', 'operation']), true, args => {
			const r = idleRecorder(args.project);
			macroData(r, {revision: args.revision});
			const {operation, step} = args;
			if (operation === 'undo') {
				check(r.panel_history?.length, 'No panel history.');
				r.undoPanel();
			} else if (operation === 'clear') {
				check(r.steps.length, 'Panel empty.');
				r.clear();
			} else {
				check(step < r.steps.length, 'Invalid step.');
				if (operation === 'remove') r.removeStep(step);
				else {
					const delta = operation === 'up' ? -1 : 1;
					check(step + delta >= 0 && step + delta < r.steps.length, 'Cannot move past the end.');
					r.moveStep(step, delta);
				}
			}
			r.selected_library = -1;
			r.changed();
			return macroState();
		});

	// Replay a private snapshot via the native play loop (including its waits,
	// selection, undo and dialog handling). Do not replace global methods or
	// rewrite stored steps. The proxy forwards playback state to the real panel.
	function prepareSteps(steps, args) {
		check(steps.length && steps.length <= 512, 'Choose a macro with 1–512 steps.');
		let afterSelectAll = false;
		return steps.map((raw, i) => {
			const issue = macroStepIssue(raw);
			check(!issue, 'Step ' + i + ': ' + issue + '. Use the native panel for this macro.');
			const step = JSON.parse(JSON.stringify(raw));
			if (step.type === 'texture_delete') {
				check(args.allow_texture_delete === true, 'Review delete targets and explicitly allow texture deletion.');
			}
			// Legacy select-all recordings stored every original node name.
			if (args.selection === 'after_select_all' && afterSelectAll && needsNames(step) &&
				['toggle_visibility', 'create_texture'].includes(step.id)) {
				step.selection = {all: true, groups: [], elements: []};
			}
			if (step.id !== 'toggle_visibility') afterSelectAll = step.type === 'action' && step.id === 'select_all';
			return step;
		});
	}
	function checkNames(step, i) {
		if (!needsNames(step)) return;
		const groups = new Set(Group.all.map(g => g.name));
		const elements = new Set(Outliner.elements.map(e => e.type + ':' + e.name));
		const found = (step.selection.groups || []).every(n => groups.has(n)) &&
			(step.selection.elements || []).every(e => groups.has(e.name) || elements.has(e.type + ':' + e.name));
		check(found, 'Step ' + i + ': named selection not found. Check the project or legacy select-all setting.');
	}
	class MacroError extends Error {}
	function ensurePlayback(test, message) {
		if (!test) throw new MacroError(message);
	}
	async function runPanel(r, steps, job) {
		const project = Project;
		const cancel = () => {
			job.status = 'stopping';
			if (r.playing) r.cancelPlayback();
		};
		const switched = Blockbench.on('select_project', cancel);
		let created = false;
		const guard = () => {
			ensurePlayback(Project === project && !Dialog.open && !Undo.current_save, 'Tab, dialog or active edit changed.');
			ensurePlayback(!disabled && Settings.get('community_macro_recorder'), 'Playback disabled.');
		};
		async function runStep(step) {
			if (job.status === 'stopping' || r.cancel_requested) return;
			guard();
			const i = r.step_index;
			job.step = i;
			checkNames(step, i);
			ensurePlayback(!macroStepIssue(step), 'Action no longer available.');
			if (step.type === 'texture_delete') {
				const targets = new Set(), existing = [];
				for (const n of step.textures) {
					const match = Texture.all.filter(t => t.name === n && !r.run_created_textures.has(t.uuid));
					ensurePlayback(match.length <= 1 && !targets.has(n), 'Ambiguous texture deletion. Use the panel.');
					targets.add(n);
					if (match.length) existing.push(n);
				}
				if (created) ensurePlayback(Texture.all.some(t => r.run_created_textures.has(t.uuid)), 'New texture missing. Deletion stopped.');
				// A new blank project often has no old texture. Preserve this run's
				// creations and allow the following mirror step to proceed.
				job.missing_textures += step.textures.length - existing.length;
				if (!existing.length) {
					job.skipped++;
					return;
				}
				step.textures = existing;
			}
			const count = r.run_created_textures.size;
			await r.runStep(step);
			if (r.cancel_requested || job.status === 'stopping') return;
			guard();
			// Native playback logs skipped actions instead of rejecting the promise.
			// Never let a failed creation fall through to deletion of the old texture.
			ensurePlayback(!r.log.length, 'Step was skipped or reported a warning. Inspect the panel log before continuing.');
			if (step.type === 'action' && step.id === 'create_texture') {
				ensurePlayback(r.run_created_textures.size > count, 'Texture creation did not complete.');
				created = true;
			}
			job.completed++;
		}
		const playback = new Proxy(r, {
			get(target, key) {
				if (key === 'steps') return steps;
				if (key === 'runStep') return runStep;
				const value = target[key];
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		try {
			guard();
			await r.play.call(playback);
			if (r.cancel_requested) job.status = 'stopping';
			if (job.status === 'running') ensurePlayback(job.completed + job.skipped === job.total, 'Playback ended early.');
		} finally {
			switched?.delete();
		}
	}
	const playbackOptions = {
		project: macroProject, revision: macroRevision, ...macroSource,
		selection: {...choice('recorded', 'after_select_all'), description: 'Default recorded. Opt in only for old select_all → visibility → create_texture macros recorded on another model.'},
		allow_texture_delete: {type: 'boolean', description: 'Set true only after reviewing the recorded texture deletion targets.'}
	};
	tool('play_macro', 'Replay a reviewed panel or library macro once on this project. Library replay leaves panel steps intact. Poll get_macro_state for completion. Earlier steps may already have applied on failure.',
		obj(playbackOptions, ['project', 'revision']), true, args => {
			const r = idleRecorder(args.project);
			const {name, steps} = macroData(r, args);
			const snapshot = prepareSteps(steps, args);
			snapshot.forEach(checkNames);
			const job = {run: ++macroSequence, name, project: args.project, status: 'running', completed: 0, skipped: 0, missing_textures: 0, total: snapshot.length, step: -1};
			macroJob = job;
			// Texture generation can outlive the HTTP request; return a receipt.
			runPanel(r, snapshot, job).then(() => {
				job.status = job.status === 'stopping' ? 'cancelled' : 'finished';
			}, err => {
				job.status = 'failed';
				job.error = err instanceof MacroError ? err.message : 'Playback interrupted. Inspect the macro panel.';
			});
			return {...job};
		});
	tool('stop_macro', 'Request cancellation after the current playback step. No rollback. Can be used while a dialog is open.',
		obj({run: num(1, Number.MAX_SAFE_INTEGER, 'integer')}, ['run']), true, ({run}) => {
			check(macroBusy() && macroJob.run === run, 'No matching active MCP playback.');
			macroJob.status = 'stopping';
			const r = window.MacroRecorder;
			if (r?.playing && !r.cancel_requested) r.cancelPlayback();
			return macroState();
		});
	tool('macro_file_dialog', 'Open the native load or save dialog. The user chooses a file in Community. Inspect the panel afterwards to verify the result.',
		obj({project: macroProject, operation: choice('load', 'save')}, ['project', 'operation']), true, args => {
			const r = idleRecorder(args.project);
			if (args.operation === 'save') check(r.steps.length, 'Panel empty.');
			if (args.operation === 'load') r.load();
			else r.save();
			return {requested: args.operation, verify: 'Check the native file dialog and inspect_macro. This is not a completion receipt.'};
		});

	// 无状态 Streamable HTTP。每个 POST 一条 JSON-RPC 消息，无需常驻事件流。
	const resource = {uri: 'blockbench://project/active', name: 'Active project', mimeType: 'application/json'};
	const failure = (id, code, message) => ({jsonrpc: '2.0', id, error: {code, message}});
	async function dispatch(request) {
		if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
			return failure(null, -32600, 'Invalid Request');
		}
		const {id, method, params = {}} = request;
		if (id === undefined) return null;
		if (typeof id !== 'string' && !Number.isSafeInteger(id)) return failure(null, -32600, 'Invalid request ID');
		const ok = result => ({jsonrpc: '2.0', id, result});
		if (!params || typeof params !== 'object' || Array.isArray(params)) return failure(id, -32602, 'Invalid params');
		switch (method) {
			case 'initialize':
				return ok({protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
					serverInfo: {name: 'blockbench-community', version: '1.1.0'},
					capabilities: {tools: {}, resources: {}},
					instructions: 'Use get_project first. Operations apply to the active tab. Refresh IDs when switching projects.'});
			case 'ping': return ok({});
			case 'resources/list': return ok({resources: [resource]});
			case 'resources/templates/list': return ok({resourceTemplates: []});
			case 'resources/read':
				if (params.uri !== resource.uri) return failure(id, -32002, 'Resource not found');
				return ok({contents: [{uri: resource.uri, mimeType: resource.mimeType, text: JSON.stringify(projectInfo())}]});
			case 'tools/list':
				return ok({tools: [...tools.values()].map(t => t.spec)});
			case 'tools/call': {
				const tool = tools.get(params.name);
				if (!tool) return failure(id, -32602, 'Tool unavailable');
				try {
					const args = params.arguments === undefined ? {} : params.arguments;
					validate(tool.spec.inputSchema, args);
					if (!['get_project', 'create_project', 'get_macro_state', 'list_macros', 'inspect_macro', 'stop_macro'].includes(params.name)) check(Project, 'Open a project first.');
					if (tool.write && params.name !== 'stop_macro') {
						check(!macroBusy() && !window.MacroRecorder?.playing, 'Wait for macro playback or stop it first.');
						check(!Project || !Undo.current_save, 'Finish the current edit first.');
						check(!Dialog.open, 'Close the open dialog before editing.');
					}
					const result = await tool.run(args);
					const content = params.name === 'capture_preview' ? result : {type: 'text', text: JSON.stringify(result)};
					return ok({content: [content]});
				} catch (err) {
					return ok({isError: true, content: [{type: 'text', text: err.message || 'Tool failed'}]});
				}
			}
			default: return failure(id, -32601, 'Method not found');
		}
	}

	// 社区版只提供 net。每条连接只处理一条带 Content-Length 的请求，随后关闭。
	function accept(socket, state) {
		if (service !== state) return socket.destroy();
		const {Buffer} = require('buffer');
		sockets.add(socket);
		const deadline = setTimeout(() => socket.destroy(), 15000);
		socket.on('error', () => socket.destroy());
		socket.once('close', () => {
			clearTimeout(deadline);
			sockets.delete(socket);
		});
		let buffer = Buffer.alloc(0), length;
		function reply(status, result, extra = '') {
			socket.removeListener('data', receive);
			if (socket.destroyed) return;
			const body = result ? JSON.stringify(result) : '';
			socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nCache-Control: no-store\r\n' +
				extra + 'Content-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
		}
		function headers(raw) {
			const lines = raw.split('\r\n');
			const request = lines.shift().match(/^([A-Z]+) (\S+) HTTP\/1\.[01]$/);
			if (!request) return reply('400 Bad Request');
			const fields = Object.create(null);
			for (const line of lines) {
				const match = line.match(/^([a-zA-Z0-9_-]+):[ \t]*(.*)$/);
				if (!match) return reply('400 Bad Request');
				const key = match[1].toLowerCase();
				if (key in fields) return reply('400 Bad Request');
				fields[key] = match[2].trim();
			}
			if (request[2] !== '/bb-mcp') return reply('404 Not Found');
			if (fields.host !== '127.0.0.1:' + port || 'origin' in fields) return reply('403 Forbidden');
			if (fields.authorization !== 'Bearer ' + state.token) {
				return reply('401 Unauthorized', null, 'WWW-Authenticate: Bearer\r\n');
			}
			if (request[1] !== 'POST') return reply('405 Method Not Allowed', null, 'Allow: POST\r\n');
			if (fields['mcp-protocol-version'] && !versions.includes(fields['mcp-protocol-version'])) {
				return reply('400 Bad Request');
			}
			if (!/^application\/json(?:\s*;|$)/i.test(fields['content-type'])) return reply('415 Unsupported Media Type');
			if ('transfer-encoding' in fields || !/^\d+$/.test(fields['content-length'])) return reply('400 Bad Request');
			if (+fields['content-length'] > 262144) return reply('413 Payload Too Large');
			length = +fields['content-length'];
		}
		function receive(chunk) {
			buffer = Buffer.concat([buffer, chunk]);
			if (length === undefined) {
				const end = buffer.indexOf('\r\n\r\n');
				if (end > 16384 || (end < 0 && buffer.length > 16384)) return reply('431 Request Header Fields Too Large');
				if (end < 0) return;
				headers(buffer.toString('latin1', 0, end));
				if (length === undefined) return;
				buffer = buffer.subarray(end + 4);
			}
			if (buffer.length < length) return;
			socket.removeListener('data', receive);
			if (buffer.length !== length || service !== state) return reply('400 Bad Request');
			let message;
			try {
				message = JSON.parse(buffer.toString('utf8'));
			} catch {
				return reply('400 Bad Request', failure(null, -32700, 'Parse error'));
			}
			dispatch(message).then(response => {
				if (response) reply('200 OK', response);
				else reply('202 Accepted');
			}).catch(() => reply('500 Internal Server Error', failure(null, -32603, 'Internal error')));
		}
		socket.on('data', receive);
	}

	function stop() {
		if (macroBusy()) {
			macroJob.status = 'stopping';
			if (window.MacroRecorder?.playing) window.MacroRecorder.cancelPlayback();
		}
		const previous = service;
		service = null;
		previous?.server.close();
		for (const socket of sockets) socket.destroy();
		sockets.clear();
	}
	function start() {
		if (disabled || service) return;
		try {
			const token = pairingToken();
			const net = require('net', {message: '仅在本机监听。配对的 Agent 可以查看视口、创建项目和编辑模型。选「总是允许」后可随软件自动启动。'});
			check(net, '未获得网络权限，MCP 服务未启动');
			const state = {token};
			const server = net.createServer(socket => accept(socket, state));
			state.server = server;
			service = state;
			server.maxConnections = 16;
			server.on('error', err => {
				if (service !== state) return;
				stop();
				Blockbench.showQuickMessage(err.code === 'EADDRINUSE' ? '端口已被占用，请更换 MCP 端口' : 'MCP 服务启动失败', 4000);
			});
			server.listen(port, '127.0.0.1', () => {
				if (service !== state) server.close();
			});
		} catch (err) {
			stop();
			Blockbench.showQuickMessage(err.message || '无法启动 MCP 服务', 4000);
		}
	}
	// 本机配对一次，重启和插件重载沿用。重置时先断开所有旧连接。
	function pairingToken() {
		let value = localStorage.getItem(tokenKey);
		if (!/^[a-f0-9]{48}$/.test(value)) {
			value = require('crypto').randomBytes(24).toString('hex');
			localStorage.setItem(tokenKey, value);
		}
		return value;
	}

	function settings() {
		const running = !!service;
		dialog = new Dialog({
			id: actionId, title: 'Blockbench MCP', width: 560,
			form: {
				status: {type: 'info', text: running ? '运行中 · 已配对的 Agent 可查看视口并编辑当前项目。' : '服务已停止。'},
				...(running ? {
					url: {label: '服务地址', type: 'text', value: 'http://127.0.0.1:' + port + '/bb-mcp', readonly: true},
					token: {label: 'Bearer 令牌', type: 'text', value: service.token, readonly: true},
					note: {type: 'info', text: '只需在可信客户端配置一次。重置令牌会断开所有客户端，需重新配对。'}
				} : {
					port: {label: '本机端口', type: 'number', min: 1024, max: 65535, step: 1, value: port}
				})
			},
			buttons: running ? ['重置令牌', '暂停服务', '关闭'] : ['启动服务', '关闭'],
			confirmIndex: running ? 2 : 0,
			cancelIndex: running ? 2 : 1,
			onButton(button) {
				if (running) {
					if (button === 1) {
						stop();
						Blockbench.showQuickMessage('本次已暂停，下次加载插件时自动启动');
					} else if (button === 0) {
						stop();
						localStorage.removeItem(tokenKey);
						start();
						Blockbench.showQuickMessage('已重置，请重新配对客户端');
					}
				} else if (button === 0) {
					const requested = this.getFormResult().port;
					if (!Number.isInteger(requested) || requested < 1024 || requested > 65535) {
						Blockbench.showQuickMessage('请输入 1024 至 65535 之间的整数端口');
						return false;
					}
					port = requested;
					localStorage.setItem(portKey, String(port));
					start();
				}
			}
		});
		dialog.show();
	}

	function dispose() {
		if (disabled) return;
		disabled = true;
		clearTimeout(timer);
		stop();
		if (dialog && Dialog.open === dialog) dialog.hide();
		action?.delete();
		if (window[instance] === dispose) delete window[instance];
	}

	BBPlugin.register('community_mcp', {
		title: 'Blockbench MCP 社区版',
		author: 'DanielFQZ',
		description: '通过本机 MCP 查看与编辑模型、纹理、UV 和骨骼动画，操作社区版宏录制面板与宏库。',
		icon: 'hub',
		version: '1.1.0',
		variant: 'desktop',
		min_version: '5.4.32',
		tags: ['MCP', 'Modeling', 'Animation'],
		new_repository_format: true,
		has_changelog: true,
		repository: 'https://github.com/TT432/blockbench-plugins',
		bug_tracker: 'https://github.com/TT432/blockbench-plugins/issues',
		onload() {
			// 从文件加载与启动恢复可能重叠，先清理本插件的旧实例及遗留菜单。
			window[instance]?.();
			window[instance] = dispose;
			disabled = false;
			const menu = MenuBar.menus.tools;
			for (const entry of [...menu.structure]) {
				if (entry?.id === actionId) menu.removeAction(entry);
			}
			const saved = Number(localStorage.getItem(portKey));
			port = Number.isInteger(saved) && saved >= 1024 && saved <= 65535 ? saved : 3000;
			action = new Action(actionId, {name: 'Blockbench MCP', icon: 'hub', click: settings});
			MenuBar.addAction(action, 'tools');
			timer = setTimeout(start, 0);
		},
		onunload: dispose,
		onuninstall() {
			dispose();
			localStorage.removeItem(tokenKey);
			localStorage.removeItem(portKey);
		}
	});
})();
