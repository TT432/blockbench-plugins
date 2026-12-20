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
					serverInfo: {name: 'blockbench-community', version: '1.0.0'},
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
					if (params.name !== 'get_project' && params.name !== 'create_project') check(Project, 'Open a project first.');
					if (tool.write) {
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
		description: '通过本机 MCP 服务让 AI 客户端查看模型和预览图，自动连接并编辑模型、纹理、UV 和骨骼动画。',
		icon: 'hub',
		version: '1.0.0',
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
