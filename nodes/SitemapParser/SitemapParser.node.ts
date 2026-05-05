import type {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IDataObject,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { XMLParser } from 'fast-xml-parser';
import * as zlib from 'zlib';
import { promisify } from 'util';

const gunzip = promisify(zlib.gunzip);

interface SitemapUrl {
	loc: string;
	lastmod?: string;
	changefreq?: string;
	priority?: string;
}

interface DiscoveredUrl {
	url: string;
	lastmod?: string;
	changefreq?: string;
	priority?: string;
	depth: number;
	source: string;
}

export class SitemapParser implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Sitemap Parser',
		name: 'sitemapParser',
		icon: { light: 'file:sitemap.svg', dark: 'file:sitemap.dark.svg' },
		group: ['input'],
		version: 1,
		subtitle:
			'={{$parameter["inputType"] === "domain" ? "Domain: " + $parameter["url"] : "Sitemap: " + $parameter["url"]}}',
		description:
			'Recursively parse XML sitemaps and extract all URLs. Supports sitemap indexes, child sitemaps, gzip-compressed sitemaps, and automatic sitemap discovery from domains.',
		defaults: {
			name: 'Sitemap Parser',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		properties: [
			{
				displayName: 'Input Type',
				name: 'inputType',
				type: 'options',
				options: [
					{
						name: 'Domain',
						value: 'domain',
						description:
							'Provide a domain (e.g., example.com) and the node will auto-discover sitemaps from robots.txt and common paths',
					},
					{
						name: 'Sitemap URL',
						value: 'sitemapUrl',
						description:
							'Provide a direct URL to a sitemap.xml file (e.g., https://example.com/sitemap.xml)',
					},
				],
				default: 'sitemapUrl',
				description:
					'Choose whether to provide a domain for auto-discovery or a direct sitemap URL',
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://example.com/sitemap.xml',
				description: 'The domain or sitemap URL to parse',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Concurrency',
						name: 'concurrency',
						type: 'number',
						default: 5,
						description: 'Maximum number of concurrent HTTP requests',
						typeOptions: {
							minValue: 1,
							maxValue: 20,
						},
					},
					{
						displayName: 'Custom User Agent',
						name: 'userAgent',
						type: 'string',
						default: 'n8n-sitemap-parser/1.0',
						description: 'User-Agent header for HTTP requests',
					},
					{
						displayName: 'Exclude Pattern',
						name: 'excludePattern',
						type: 'string',
						default: '',
						placeholder: '.*\\.(jpg|png|gif)$',
						description:
							'Optional regex pattern to exclude URLs (matching URLs are excluded)',
					},
					{
						displayName: 'Flatten Output',
						name: 'flattenOutput',
						type: 'boolean',
						default: true,
						description:
							'Whether to output each URL as a separate item (true) or all URLs in a single item array (false)',
					},
					{
						displayName: 'Include Sitemap Metadata',
						name: 'includeMetadata',
						type: 'boolean',
						default: true,
						description:
							'Whether to include lastmod, changefreq, and priority in output',
					},
					{
						displayName: 'Max Recursion Depth',
						name: 'maxDepth',
						type: 'number',
						default: 10,
						description:
							'Maximum depth for recursive sitemap index traversal (prevents infinite loops)',
						typeOptions: {
							minValue: 1,
							maxValue: 50,
						},
					},
					{
						displayName: 'Request Timeout (Seconds)',
						name: 'timeout',
						type: 'number',
						default: 30,
						description: 'Timeout for each HTTP request in seconds',
						typeOptions: {
							minValue: 5,
							maxValue: 120,
						},
					},
					{
						displayName: 'URL Filter Pattern',
						name: 'filterPattern',
						type: 'string',
						default: '',
						placeholder: '.*\\/products\\/.*',
						description:
							'Optional regex pattern to filter URLs (only matching URLs are included)',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const inputType = this.getNodeParameter('inputType', itemIndex) as string;
				const url = this.getNodeParameter('url', itemIndex) as string;
				const options = this.getNodeParameter('options', itemIndex, {}) as {
					maxDepth?: number;
					concurrency?: number;
					timeout?: number;
					userAgent?: string;
					filterPattern?: string;
					excludePattern?: string;
					includeMetadata?: boolean;
					flattenOutput?: boolean;
				};

				const maxDepth = options.maxDepth ?? 10;
				const concurrency = options.concurrency ?? 5;
				const timeout = options.timeout ?? 30;
				const userAgent = options.userAgent ?? 'n8n-sitemap-parser/1.0';
				const includeMetadata = options.includeMetadata ?? true;
				const flattenOutput = options.flattenOutput ?? true;

				let filterRegex: RegExp | undefined;
				let excludeRegex: RegExp | undefined;

				if (options.filterPattern) {
					try {
						filterRegex = new RegExp(options.filterPattern);
					} catch {
						throw new NodeOperationError(
							this.getNode(),
							`Invalid filter pattern regex: ${options.filterPattern}`,
							{ itemIndex },
						);
					}
				}

				if (options.excludePattern) {
					try {
						excludeRegex = new RegExp(options.excludePattern);
					} catch {
						throw new NodeOperationError(
							this.getNode(),
							`Invalid exclude pattern regex: ${options.excludePattern}`,
							{ itemIndex },
						);
					}
				}

				// Normalize URL
				let targetUrl = url.trim();
				if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
					targetUrl = `https://${targetUrl}`;
				}

				// Remove trailing slash for domain mode
				if (inputType === 'domain') {
					targetUrl = targetUrl.replace(/\/+$/, '');
				}

				// Discover sitemaps
				const sitemapUrls: string[] = [];

				if (inputType === 'domain') {
					// Try to discover sitemaps from the domain
					const discovered = await discoverSitemaps(this, targetUrl, userAgent, timeout);
					for (const d of discovered) sitemapUrls.push(d);
				} else {
					// Direct sitemap URL
					sitemapUrls.push(targetUrl);
				}

				if (sitemapUrls.length === 0) {
					throw new NodeOperationError(
						this.getNode(),
						`No sitemaps found for ${targetUrl}. Tried robots.txt and common sitemap paths.`,
						{ itemIndex },
					);
				}

				// Parse all discovered sitemaps recursively
				const allUrls: DiscoveredUrl[] = [];
				const visited = new Set<string>();

				for (const sitemapUrl of sitemapUrls) {
					const urls = await parseSitemapRecursive(
						this,
						sitemapUrl,
						maxDepth,
						concurrency,
						timeout,
						userAgent,
						visited,
					);
					for (const u of urls) allUrls.push(u);
				}

				// Apply filters
				let filteredUrls = allUrls;

				if (filterRegex) {
					filteredUrls = filteredUrls.filter((u) => filterRegex!.test(u.url));
				}

				if (excludeRegex) {
					filteredUrls = filteredUrls.filter((u) => !excludeRegex!.test(u.url));
				}

				// Output
				if (flattenOutput) {
					for (const urlData of filteredUrls) {
						const output: IDataObject = { url: urlData.url };
						if (includeMetadata) {
							if (urlData.lastmod) output.lastmod = urlData.lastmod;
							if (urlData.changefreq) output.changefreq = urlData.changefreq;
							if (urlData.priority) output.priority = urlData.priority;
							output.depth = urlData.depth;
							output.source = urlData.source;
						}
						returnData.push({ json: output, pairedItem: itemIndex });
					}
				} else {
					returnData.push({
						json: {
							totalUrls: filteredUrls.length,
							sitemapsParsed: sitemapUrls.length,
							urls: filteredUrls.map((u) => ({
								url: u.url,
								...(includeMetadata
									? {
											lastmod: u.lastmod,
											changefreq: u.changefreq,
											priority: u.priority,
											depth: u.depth,
											source: u.source,
										}
									: {}),
							})),
						},
						pairedItem: itemIndex,
					});
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: itemIndex,
					});
					continue;
				}
				if (error instanceof NodeOperationError) {
					throw error;
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex });
			}
		}

		return [returnData];
	}
}

// ─── Helper Functions ──────────────────────────────────────────────────────────

async function fetchSitemapContent(
	context: IExecuteFunctions,
	url: string,
	timeoutSeconds: number,
	userAgent: string,
): Promise<string> {
	const isGzipped = url.endsWith('.gz');

	// Use n8n's httpRequest helper
	const response = await context.helpers.httpRequest({
		method: 'GET',
		url,
		headers: {
			'User-Agent': userAgent,
			Accept: 'application/xml, text/xml, */*',
			'Accept-Encoding': 'gzip, deflate',
		},
		timeout: timeoutSeconds * 1000,
		ignoreHttpStatusErrors: true,
	});

	let content: string;
	if (typeof response === 'string') {
		content = response;
	} else if (Buffer.isBuffer(response)) {
		if (isGzipped) {
			const decompressed = await gunzip(response);
			content = decompressed.toString('utf-8');
		} else {
			content = response.toString('utf-8');
		}
	} else {
		// JSON object or other - stringify it (shouldn't happen for XML)
		content = String(response);
	}

	return content;
}

function parseXml(xmlContent: string): Record<string, unknown> {
	const parser = new XMLParser({
		ignoreAttributes: false,
		attributeNamePrefix: '@_',
		isArray: (name) => {
			// Force arrays for sitemap and url elements
			if (name === 'sitemap' || name === 'url') return true;
			return false;
		},
	});
	return parser.parse(xmlContent) as Record<string, unknown>;
}

async function discoverSitemaps(
	context: IExecuteFunctions,
	domain: string,
	userAgent: string,
	timeout: number,
): Promise<string[]> {
	const sitemapUrls: string[] = [];
	const visited = new Set<string>();

	// Ensure domain has protocol
	let baseUrl = domain;
	if (!baseUrl.startsWith('http')) {
		baseUrl = `https://${baseUrl}`;
	}
	baseUrl = baseUrl.replace(/\/+$/, '');

	// Strategy 1: Check robots.txt
	try {
		const robotsUrl = `${baseUrl}/robots.txt`;
		const robotsText = await fetchSitemapContent(context, robotsUrl, timeout, userAgent);

		const sitemapMatches = robotsText.match(/^Sitemap:\s*(.+)$/gim);
		if (sitemapMatches) {
			for (const match of sitemapMatches) {
				const sitemapUrl = match.replace(/^Sitemap:\s*/i, '').trim();
				if (sitemapUrl && !visited.has(sitemapUrl)) {
					visited.add(sitemapUrl);
					sitemapUrls.push(sitemapUrl);
				}
			}
		}
	} catch {
		// robots.txt not found or not accessible, continue
	}

	// Strategy 2: Try common sitemap paths
	const commonPaths = [
		'/sitemap.xml',
		'/sitemap_index.xml',
		'/sitemap-index.xml',
		'/sitemapindex.xml',
		'/sitemaps.xml',
		'/sitemap1.xml',
		'/post-sitemap.xml',
		'/page-sitemap.xml',
		'/product-sitemap.xml',
		'/category-sitemap.xml',
		'/wp-sitemap.xml',
	];

	for (const path of commonPaths) {
		const sitemapUrl = `${baseUrl}${path}`;
		if (!visited.has(sitemapUrl)) {
			try {
				const content = await fetchSitemapContent(context, sitemapUrl, timeout, userAgent);

				// Check if it's a valid XML sitemap
				if (
					content.includes('<?xml') ||
					content.includes('<urlset') ||
					content.includes('<sitemapindex')
				) {
					visited.add(sitemapUrl);
					sitemapUrls.push(sitemapUrl);
					// Found at least one, don't try more common paths
					break;
				}
			} catch {
				// Path doesn't exist, try next
			}
		}
	}

	return sitemapUrls;
}

async function parseSitemapRecursive(
	context: IExecuteFunctions,
	startUrl: string,
	maxDepth: number,
	concurrency: number,
	timeout: number,
	userAgent: string,
	visited: Set<string>,
): Promise<DiscoveredUrl[]> {
	const results: DiscoveredUrl[] = [];

	// Queue of [url, depth] to process iteratively — avoids call stack overflow
	const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];

	while (queue.length > 0) {
		// Drain current batch (all items at current frontier)
		const batch = queue.splice(0);

		const batchResults = await processWithConcurrency(
			batch,
			async (item) => {
				const { url, depth } = item;

				if (depth > maxDepth) return { urls: [] as DiscoveredUrl[], children: [] as Array<{ url: string; depth: number }> };

				const normalizedUrl = url.trim();
				if (visited.has(normalizedUrl)) return { urls: [] as DiscoveredUrl[], children: [] as Array<{ url: string; depth: number }> };
				visited.add(normalizedUrl);

				let xmlContent: string;
				try {
					xmlContent = await fetchSitemapContent(context, normalizedUrl, timeout, userAgent);
				} catch {
					return { urls: [] as DiscoveredUrl[], children: [] as Array<{ url: string; depth: number }> };
				}

				let parsed: Record<string, unknown>;
				try {
					parsed = parseXml(xmlContent);
				} catch {
					return { urls: [] as DiscoveredUrl[], children: [] as Array<{ url: string; depth: number }> };
				}

				const urls: DiscoveredUrl[] = [];
				const children: Array<{ url: string; depth: number }> = [];

				// Sitemap index → enqueue children
				if (parsed.sitemapindex) {
					const sitemapindex = parsed.sitemapindex as Record<string, unknown>;
					const sitemaps = sitemapindex.sitemap as SitemapUrl[] | SitemapUrl | undefined;
					if (sitemaps) {
						const arr = Array.isArray(sitemaps) ? sitemaps : [sitemaps];
						for (const s of arr) {
							const loc = extractText(s.loc);
							if (loc) children.push({ url: loc, depth: depth + 1 });
						}
					}
				}

				// URL set → collect URLs
				if (parsed.urlset) {
					const urlset = parsed.urlset as Record<string, unknown>;
					const urlEntries = urlset.url as SitemapUrl[] | SitemapUrl | undefined;
					if (urlEntries) {
						const arr = Array.isArray(urlEntries) ? urlEntries : [urlEntries];
						for (const entry of arr) {
							const loc = extractText(entry.loc);
							if (loc) {
								urls.push({
									url: loc,
									lastmod: extractText(entry.lastmod),
									changefreq: extractText(entry.changefreq),
									priority: extractText(entry.priority),
									depth,
									source: normalizedUrl,
								});
							}
						}
					}
				}

				return { urls, children };
			},
			concurrency,
		);

		// Collect URLs and enqueue children for next iteration
		for (const { urls, children } of batchResults) {
			for (const u of urls) results.push(u);
			for (const c of children) queue.push(c);
		}
	}

	return results;
}

function extractText(value: unknown): string | undefined {
	if (typeof value === 'string') return value;
	if (typeof value === 'object' && value !== null) {
		// Handle CDATA or text nodes from XML parser
		const obj = value as Record<string, unknown>;
		if (typeof obj['#text'] === 'string') return obj['#text'];
	}
	return undefined;
}

async function processWithConcurrency<T, R>(
	items: T[],
	processor: (item: T) => Promise<R>,
	concurrency: number,
): Promise<R[]> {
	const results: R[] = [];
	let index = 0;

	async function worker() {
		while (index < items.length) {
			const currentIndex = index++;
			results[currentIndex] = await processor(items[currentIndex]);
		}
	}

	const workers = [];
	for (let i = 0; i < Math.min(concurrency, items.length); i++) {
		workers.push(worker());
	}

	await Promise.all(workers);
	return results;
}
