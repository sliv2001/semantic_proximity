import { App, Plugin, ItemView, WorkspaceLeaf, TFile, Notice, PluginSettingTab, Setting } from 'obsidian';
import { UMAP } from 'umap-js';

interface SemanticProximitySettings {
	maxNotes: number;
	ollamaUrl: string;
	ollamaModel: string;
	minNeighbors: number;
}

const DEFAULT_SETTINGS: SemanticProximitySettings = {
	maxNotes: 100,
	ollamaUrl: 'http://localhost:11434',
	ollamaModel: 'nomic-embed-text',
	minNeighbors: 5
}

interface NoteEmbedding {
	file: TFile;
	embedding: number[];
	position?: { x: number; y: number };
}

export default class SemanticProximityPlugin extends Plugin {
	settings: SemanticProximitySettings;

	async onload() {
		await this.loadSettings();

		// Регистрация view
		this.registerView(
			VIEW_TYPE_SEMANTIC_MAP,
			(leaf) => new SemanticMapView(leaf, this)
		);

		// Добавление команды для открытия карты
		this.addCommand({
			id: 'open-semantic-map',
			name: 'Открыть карту семантической близости',
			callback: () => {
				this.activateView();
			}
		});

		// Добавление иконки в левую панель
		this.addRibbonIcon('map', 'Semantic Proximity Map', () => {
			this.activateView();
		});

		// Добавление настроек
		this.addSettingTab(new SemanticProximitySettingTab(this.app, this));
	}

	async activateView() {
		const { workspace } = this.app;

		let leaf: WorkspaceLeaf | null = null;
		const leaves = workspace.getLeavesOfType(VIEW_TYPE_SEMANTIC_MAP);

		if (leaves.length > 0) {
			// View уже открыт, переключаемся на него
			leaf = leaves[0];
		} else {
			// Создаём новый view в правой панели
			leaf = workspace.getRightLeaf(false);
			await leaf?.setViewState({ type: VIEW_TYPE_SEMANTIC_MAP, active: true });
		}

		if (leaf) {
			workspace.revealLeaf(leaf);
		}
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	onunload() {
		// Cleanup
	}
}

const VIEW_TYPE_SEMANTIC_MAP = "semantic-proximity-map";

class SemanticMapView extends ItemView {
	plugin: SemanticProximityPlugin;
	canvas: HTMLCanvasElement;
	ctx: CanvasRenderingContext2D | null;
	noteEmbeddings: NoteEmbedding[] = [];
	isLoading = false;
	hoveredNote: NoteEmbedding | null = null;
	scale = 1;
	offsetX = 0;
	offsetY = 0;
	isDragging = false;
	lastMouseX = 0;
	lastMouseY = 0;

	constructor(leaf: WorkspaceLeaf, plugin: SemanticProximityPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_SEMANTIC_MAP;
	}

	getDisplayText(): string {
		return "Semantic Proximity Map";
	}

	getIcon(): string {
		return "map";
	}

	async onOpen() {
		const container = this.containerEl.children[1];
		container.empty();
		container.addClass('semantic-proximity-container');

		// Создание UI
		const header = container.createDiv({ cls: 'semantic-proximity-header' });
		const button = header.createEl('button', { text: 'Обновить карту' });
		button.addEventListener('click', () => this.generateMap());

		const statusDiv = container.createDiv({ cls: 'semantic-proximity-status' });
		statusDiv.id = 'semantic-status';

		// Создание canvas
		this.canvas = container.createEl('canvas', { cls: 'semantic-proximity-canvas' });
		this.ctx = this.canvas.getContext('2d');

		// Установка размеров canvas
		this.resizeCanvas();
		window.addEventListener('resize', () => this.resizeCanvas());

		// Добавление обработчиков событий для интерактивности
		this.setupCanvasInteractions();

		// Добавление стилей
		this.addStyles();
	}

	resizeCanvas() {
		if (!this.canvas) return;
		const container = this.containerEl.children[1] as HTMLElement;
		const rect = container.getBoundingClientRect();
		this.canvas.width = rect.width - 40;
		this.canvas.height = rect.height - 100;
		this.render();
	}

	setupCanvasInteractions() {
		// Движение мыши для отображения подсказок
		this.canvas.addEventListener('mousemove', (e) => {
			const rect = this.canvas.getBoundingClientRect();
			const mouseX = (e.clientX - rect.left - this.offsetX) / this.scale;
			const mouseY = (e.clientY - rect.top - this.offsetY) / this.scale;

			// Проверка, находится ли курсор над точкой
			let foundNote = null;
			for (const note of this.noteEmbeddings) {
				if (note.position) {
					const dx = mouseX - note.position.x;
					const dy = mouseY - note.position.y;
					const distance = Math.sqrt(dx * dx + dy * dy);
					if (distance < 10) {
						foundNote = note;
						break;
					}
				}
			}

			if (foundNote !== this.hoveredNote) {
				this.hoveredNote = foundNote;
				this.render();
			}

			// Перетаскивание
			if (this.isDragging) {
				const deltaX = e.clientX - this.lastMouseX;
				const deltaY = e.clientY - this.lastMouseY;
				this.offsetX += deltaX;
				this.offsetY += deltaY;
				this.lastMouseX = e.clientX;
				this.lastMouseY = e.clientY;
				this.render();
			}
		});

		// Клик для открытия заметки
		this.canvas.addEventListener('click', (e) => {
			if (this.hoveredNote) {
				this.app.workspace.getLeaf(false).openFile(this.hoveredNote.file);
			}
		});

		// Перетаскивание карты
		this.canvas.addEventListener('mousedown', (e) => {
			this.isDragging = true;
			this.lastMouseX = e.clientX;
			this.lastMouseY = e.clientY;
		});

		this.canvas.addEventListener('mouseup', () => {
			this.isDragging = false;
		});

		this.canvas.addEventListener('mouseleave', () => {
			this.isDragging = false;
			this.hoveredNote = null;
			this.render();
		});

		// Зум колёсиком мыши
		this.canvas.addEventListener('wheel', (e) => {
			e.preventDefault();
			const delta = e.deltaY > 0 ? 0.9 : 1.1;
			this.scale *= delta;
			this.scale = Math.max(0.1, Math.min(5, this.scale));
			this.render();
		});
	}

	async getOllamaEmbedding(text: string): Promise<number[]> {
		const response = await fetch(`${this.plugin.settings.ollamaUrl}/api/embeddings`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: this.plugin.settings.ollamaModel,
				prompt: text
			})
		});

		if (!response.ok) {
			throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
		}

		const data = await response.json();
		return data.embedding;
	}

	async generateMap() {
		if (this.isLoading) {
			new Notice('Карта уже генерируется...');
			return;
		}

		this.isLoading = true;
		this.updateStatus('Загрузка заметок...');

		try {
			// 1. Проверка доступности Ollama
			try {
				const testResponse = await fetch(`${this.plugin.settings.ollamaUrl}/api/tags`);
				if (!testResponse.ok) {
					throw new Error('Ollama недоступен');
				}
			} catch (error) {
				new Notice(`Не удалось подключиться к Ollama по адресу ${this.plugin.settings.ollamaUrl}. Убедитесь, что Ollama запущен.`);
				this.updateStatus('Ошибка: Ollama недоступен');
				this.isLoading = false;
				return;
			}

			// 2. Получение всех markdown файлов
			const files = this.app.vault.getMarkdownFiles();
			const limitedFiles = files.slice(0, this.plugin.settings.maxNotes);

			this.updateStatus(`Обработка ${limitedFiles.length} заметок...`);

			// 3. Чтение содержимого заметок
			const notes: { file: TFile; content: string }[] = [];
			for (const file of limitedFiles) {
				const content = await this.app.vault.cachedRead(file);
				if (content.trim().length > 0) {
					notes.push({ file, content });
				}
			}

			if (notes.length < 2) {
				new Notice('Недостаточно заметок для построения карты (минимум 2)');
				this.isLoading = false;
				return;
			}

			this.updateStatus('Вычисление embeddings через Ollama...');

			// 4. Получение embeddings через Ollama
			const embeddings: number[][] = [];
			for (let i = 0; i < notes.length; i++) {
				const note = notes[i];
				// Обрезаем текст до разумного размера
				const truncatedContent = note.content.slice(0, 2000);

				try {
					const embedding = await this.getOllamaEmbedding(truncatedContent);
					embeddings.push(embedding);

					if ((i + 1) % 5 === 0) {
						this.updateStatus(`Обработано ${i + 1}/${notes.length} заметок...`);
					}
				} catch (error) {
					console.error(`Ошибка при получении embedding для ${note.file.basename}:`, error);
					new Notice(`Ошибка при обработке ${note.file.basename}: ${error.message}`);
					this.isLoading = false;
					return;
				}
			}

			this.updateStatus('Снижение размерности...');

			// 5. Снижение размерности с помощью UMAP
			const umap = new UMAP({
				nComponents: 2,
				nNeighbors: Math.min(this.plugin.settings.minNeighbors, notes.length - 1),
				minDist: 0.1,
				spread: 1.0
			});

			const positions = umap.fit(embeddings);

			// 6. Нормализация координат для отображения на canvas
			const minX = Math.min(...positions.map(p => p[0]));
			const maxX = Math.max(...positions.map(p => p[0]));
			const minY = Math.min(...positions.map(p => p[1]));
			const maxY = Math.max(...positions.map(p => p[1]));

			const padding = 50;
			const width = this.canvas.width - padding * 2;
			const height = this.canvas.height - padding * 2;

			this.noteEmbeddings = notes.map((note, i) => ({
				file: note.file,
				embedding: embeddings[i],
				position: {
					x: padding + ((positions[i][0] - minX) / (maxX - minX)) * width,
					y: padding + ((positions[i][1] - minY) / (maxY - minY)) * height
				}
			}));

			// 7. Отрисовка
			this.render();
			this.updateStatus(`Готово! Отображено ${this.noteEmbeddings.length} заметок.`);
			new Notice('Карта семантической близости построена!');

		} catch (error) {
			console.error('Ошибка при генерации карты:', error);
			new Notice('Ошибка при генерации карты: ' + error.message);
			this.updateStatus('Ошибка при генерации карты');
		} finally {
			this.isLoading = false;
		}
	}

	render() {
		if (!this.ctx) return;

		// Очистка canvas
		this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

		// Применение трансформаций
		this.ctx.save();
		this.ctx.translate(this.offsetX, this.offsetY);
		this.ctx.scale(this.scale, this.scale);

		// Отрисовка точек
		for (const note of this.noteEmbeddings) {
			if (!note.position) continue;

			const isHovered = note === this.hoveredNote;

			// Цвет точки
			this.ctx.fillStyle = isHovered ? '#7c3aed' : '#8b5cf6';
			this.ctx.beginPath();
			this.ctx.arc(note.position.x, note.position.y, isHovered ? 8 : 5, 0, Math.PI * 2);
			this.ctx.fill();

			// Контур для наведённой точки
			if (isHovered) {
				this.ctx.strokeStyle = '#ffffff';
				this.ctx.lineWidth = 2;
				this.ctx.stroke();
			}
		}

		this.ctx.restore();

		// Отрисовка подсказки
		if (this.hoveredNote) {
			this.renderTooltip();
		}
	}

	renderTooltip() {
		if (!this.hoveredNote || !this.ctx) return;

		const fileName = this.hoveredNote.file.basename;
		this.ctx.save();

		// Размеры подсказки
		this.ctx.font = '14px sans-serif';
		const textWidth = this.ctx.measureText(fileName).width;
		const tooltipWidth = textWidth + 20;
		const tooltipHeight = 30;
		const tooltipX = 10;
		const tooltipY = 10;

		// Фон подсказки
		this.ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
		this.ctx.fillRect(tooltipX, tooltipY, tooltipWidth, tooltipHeight);

		// Текст подсказки
		this.ctx.fillStyle = '#ffffff';
		this.ctx.fillText(fileName, tooltipX + 10, tooltipY + 20);

		this.ctx.restore();
	}

	updateStatus(message: string) {
		const statusDiv = this.containerEl.querySelector('#semantic-status');
		if (statusDiv) {
			statusDiv.textContent = message;
		}
	}

	addStyles() {
		const style = document.createElement('style');
		style.textContent = `
			.semantic-proximity-container {
				display: flex;
				flex-direction: column;
				height: 100%;
				padding: 10px;
			}

			.semantic-proximity-header {
				margin-bottom: 10px;
			}

			.semantic-proximity-header button {
				padding: 8px 16px;
				background-color: var(--interactive-accent);
				color: var(--text-on-accent);
				border: none;
				border-radius: 4px;
				cursor: pointer;
				font-size: 14px;
			}

			.semantic-proximity-header button:hover {
				background-color: var(--interactive-accent-hover);
			}

			.semantic-proximity-status {
				margin-bottom: 10px;
				font-size: 13px;
				color: var(--text-muted);
			}

			.semantic-proximity-canvas {
				border: 1px solid var(--background-modifier-border);
				border-radius: 4px;
				background-color: var(--background-primary);
				cursor: grab;
			}

			.semantic-proximity-canvas:active {
				cursor: grabbing;
			}
		`;
		document.head.appendChild(style);
	}

	async onClose() {
		// Cleanup
	}
}

class SemanticProximitySettingTab extends PluginSettingTab {
	plugin: SemanticProximityPlugin;

	constructor(app: App, plugin: SemanticProximityPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		containerEl.createEl('h2', { text: 'Настройки Semantic Proximity' });

		new Setting(containerEl)
			.setName('URL Ollama сервера')
			.setDesc('Адрес локального Ollama сервера (по умолчанию: http://localhost:11434)')
			.addText(text => text
				.setPlaceholder('http://localhost:11434')
				.setValue(this.plugin.settings.ollamaUrl)
				.onChange(async (value) => {
					this.plugin.settings.ollamaUrl = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Модель Ollama')
			.setDesc('Модель для генерации embeddings (рекомендуется: nomic-embed-text)')
			.addText(text => text
				.setPlaceholder('nomic-embed-text')
				.setValue(this.plugin.settings.ollamaModel)
				.onChange(async (value) => {
					this.plugin.settings.ollamaModel = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Максимальное количество заметок')
			.setDesc('Ограничение на количество заметок для анализа (для производительности)')
			.addText(text => text
				.setPlaceholder('100')
				.setValue(String(this.plugin.settings.maxNotes))
				.onChange(async (value) => {
					const num = parseInt(value);
					if (!isNaN(num) && num > 0) {
						this.plugin.settings.maxNotes = num;
						await this.plugin.saveSettings();
					}
				}));

		new Setting(containerEl)
			.setName('Минимальное количество соседей')
			.setDesc('Параметр для алгоритма UMAP (влияет на кластеризацию)')
			.addText(text => text
				.setPlaceholder('5')
				.setValue(String(this.plugin.settings.minNeighbors))
				.onChange(async (value) => {
					const num = parseInt(value);
					if (!isNaN(num) && num > 0) {
						this.plugin.settings.minNeighbors = num;
						await this.plugin.saveSettings();
					}
				}));

		// Добавим информационный раздел
		containerEl.createEl('h3', { text: 'Установка Ollama' });
		const infoDiv = containerEl.createDiv();
		infoDiv.innerHTML = `
			<p>Для работы плагина необходимо установить и запустить Ollama:</p>
			<ol>
				<li>Скачайте Ollama с <a href="https://ollama.ai">ollama.ai</a></li>
				<li>Установите и запустите Ollama</li>
				<li>Установите модель embeddings: <code>ollama pull nomic-embed-text</code></li>
			</ol>
			<p>После этого плагин будет готов к работе!</p>
		`;
	}
}
