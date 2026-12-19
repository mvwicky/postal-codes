/**
 * @fileoverview Data downloading/extraction
 *
 * @todo Don't extract and store data. Just keep the ZIP file around.
 */

import { createWriteStream, promises as fs } from "node:fs";
import * as path from "node:path";
import process from "node:process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import * as csv from "@fast-csv/parse";
import type { ConsolaInstance } from "consola";

import { type Config, getConfig } from "./config.ts";
import { COUNTRIES, type CountryParams } from "./countries.ts";
import { logger } from "./log.ts";
import { isSuccess, newError, newSuccess, type Result } from "./result.ts";
import { GEO_COLUMNS, type GeoName, GeoNameSchema } from "./schemas.ts";
import { normKey } from "./utils.ts";
import * as zip from "./zipfiles.ts";

type CountryData = Map<string, GeoName>;
type CacheType = Map<string, CountryData>;
type LoadOptions = {
	fetchTimeout?: number;
	/** Maximum age of downloaded file in milliseconds. */
	maxAge: number;
};

const defaultCache: CacheType = new Map();

async function checkCountry(
	country: string,
): Promise<Result<[string, Readonly<CountryParams>]>> {
	const { allowedCountries } = await getConfig();
	const cNorm = normKey(country);
	if (allowedCountries.includes(cNorm)) {
		const params = COUNTRIES.get(cNorm);
		if (params) {
			return newSuccess([cNorm, params]);
		}
	}
	return newError(`Unknown country "${country}"`);
}

class DataLoader {
	readonly name: string;
	readonly #url: URL;
	readonly #dataFileName: string;
	readonly #log: ConsolaInstance;
	readonly #options: Required<LoadOptions>;
	readonly #dataDir: string;
	readonly #file: string;
	// readonly #zipFile: string;

	constructor(
		country: string,
		params: CountryParams,
		config: Config,
		{
			fetchTimeout = config.defaultTimeout,
			maxAge = config.downloadMaxAge,
		}: Partial<LoadOptions> = {},
	) {
		this.name = country;
		this.#url = params.url;
		this.#dataFileName = params.dataFileName;
		this.#log = logger().withTag(`${this.name}-data`);
		this.#options = { fetchTimeout, maxAge };
		this.#dataDir = path.resolve(process.cwd(), config.dataDir);
		// this.#zipFile = path.join(this.#dataDir, params.zipFileName);
		this.#file = path.join(this.#dataDir, params.outputFileName);
	}

	static async create(
		country: string,
		options: Partial<LoadOptions> = {},
	): Promise<Result<DataLoader>> {
		const res = await checkCountry(country);
		if (isSuccess(res)) {
			const config = await getConfig();
			return newSuccess(new this(...res.result, config, options));
		}
		return newError(res.err);
	}

	async load(): Promise<CountryData | null> {
		this.#log.debug(`Data file path: ${this.#file}`);
		const shouldFetch = await this.#checkShouldFetch();
		if (shouldFetch) {
			await fs.mkdir(this.#dataDir, { recursive: true });
			const buf = await this.#fetch();
			if (buf) {
				const res = await this.#extract(buf);
				if (!res) {
					return null;
				}
			} else {
				return null;
			}
		} else {
			this.#log.debug(`File already exists.`);
		}
		const data: CountryData = new Map();
		const fd = this.#openFile();
		for await (const [key, entry] of this.#parse(fd)) {
			data.set(key, entry);
		}
		return data.size ? data : null;
	}

	#openFile(): Bun.BunFile {
		return Bun.file(this.#file);
	}

	async #checkShouldFetch(): Promise<boolean> {
		const now = new Date();
		const { maxAge } = this.#options;
		try {
			const fd = this.#openFile();
			const stat = await fd.stat();
			const mtime = stat.mtime ?? now;
			const age = now.valueOf() - mtime.valueOf();
			this.#log.debug(`File age: ${age} (max: ${maxAge})`);
			return age > maxAge;
		} catch (_err) {
			return true;
		}
	}

	async #fetch(): Promise<ArrayBuffer | null> {
		const { fetchTimeout } = this.#options;
		this.#log.debug("Timeout", fetchTimeout);
		const signal = Number.isFinite(fetchTimeout)
			? AbortSignal.timeout(fetchTimeout)
			: undefined;
		this.#log.info(`Fetching country data`);
		try {
			const res = await fetch(this.#url, { signal });
			if (res.ok && res.body) {
				const arrBuf = await res.arrayBuffer();
				return arrBuf;
			} else {
				this.#log.warn(`Fetch error: "${res.statusText}"`);
			}
		} catch (err) {
			this.#log.warn(`Fetch error: ${err}`);
		}
		return null;
	}

	async #extract(buf: ArrayBuffer): Promise<string | null> {
		this.#log.info(`Extracting zipped data.`);
		const zipFile = await zip.fromBuffer(Buffer.from(buf));
		let resValue: string | null = null;
		for await (const entry of zipFile.eachEntry()) {
			if (entry.fileName === this.#dataFileName) {
				const outStream = await zipFile.openReadStreamPromise(entry);
				const outFile = createWriteStream(this.#file);
				await pipeline(outStream, outFile);
				resValue = this.#file;
			}
		}
		zipFile.close();
		if (resValue) {
			const now = new Date();
			await fs.utimes(resValue, now, now);
		}
		return resValue;
	}

	async *#parse(file: Bun.BunFile): AsyncGenerator<[string, GeoName]> {
		this.#log.debug("Parsing CSV data.");
		const parseStream = csv.parse({
			delimiter: "\t",
			headers: GEO_COLUMNS as unknown as string[],
		});
		const rows = file
			.stream()
			.pipeThrough(new TextDecoderStream())
			.pipeThrough<csv.Row>(
				Transform.toWeb(parseStream) as ReadableWritablePair<csv.Row>,
			);
		let [total, failed] = [0, 0];
		for await (const elem of rows) {
			total += 1;
			const res = GeoNameSchema.safeParse(elem);
			if (res.success) {
				const key = normKey(res.data.postal_code);
				yield [key, res.data];
			} else {
				failed += 1;
			}
		}
		if (failed) {
			this.#log.info(`${failed} failures out of ${total} total rows`);
		}
	}
}

export async function loadCountryData(
	country: string,
	{
		cache = defaultCache,
		forceReload = false,
		...options
	}: Partial<LoadOptions & { cache: CacheType; forceReload: boolean }> = {},
): Promise<Result<CountryData>> {
	const res = await DataLoader.create(country, options);
	if (isSuccess(res)) {
		const loader = res.result;
		const log = logger().withTag(`${loader.name}-data`);
		if (forceReload) {
			cache.delete(loader.name);
			log.info("Cache cleared.");
		} else {
			const cachedData = cache.get(loader.name);
			if (cachedData) {
				log.info("Data was cached.");
				return newSuccess(cachedData);
			}
		}
		const data = await loader.load();
		if (data?.size) {
			cache.set(loader.name, data);
			return newSuccess(data);
		}
		return newError("Unable to load data");
	} else {
		return res;
	}
}

export async function getPostalCodeInfo(
	country: string,
	code: string,
	{
		cache = defaultCache,
		forceReload = false,
		...options
	}: Partial<LoadOptions & { cache: CacheType; forceReload: boolean }> = {},
): Promise<Result<GeoName>> {
	const res = await loadCountryData(country, {
		cache,
		forceReload,
		...options,
	});
	if (isSuccess(res)) {
		const countryData = res.result;
		const codeInfo = countryData.get(normKey(code));
		if (codeInfo) {
			return newSuccess(codeInfo);
		} else {
			return newError(`Postal code info not found for ${country}, ${code}`);
		}
	}
	return res;
}
