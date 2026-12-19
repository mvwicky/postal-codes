/// <reference no-default-lib="true" />
/// <reference lib="WebWorker" />
/**
 * @fileoverview Load data with a worker.
 *
 * @todo Check out this structure: https://daviddalbusco.com/blog/type-safe-server-sent-events-pubsub
 */

import { Buffer } from "node:buffer";
import * as path from "node:path";
import process from "node:process";

import { getConfig } from "./config.ts";
import { COUNTRIES, type CountryParams } from "./countries.ts";
import { logger } from "./log.ts";
import type { GeoName } from "./schemas.ts";

declare var self: DedicatedWorkerGlobalScope;

async function fetchCountryData(url: URL): Promise<Buffer | null> {
	const res = await fetch(url);
	if (res.ok && res.body) {
		const aBuf = await res.arrayBuffer();
		return Buffer.from(aBuf);
	}
	return null;
}

async function extractCountryData(buf: Buffer, _dataFileName: string) {
	// const log = logger();
	const zipFile = new Bun.Archive(buf, { format: "zip" });
	for (const [name, file] of await zipFile.files()) {
		console.log({ name, file });
	}
}

async function loadCountryData({
	url,
	dataFileName,
}: CountryParams): Promise<Map<string, GeoName> | null> {
	const { dataDir } = await getConfig();
	const dataFilePath = path.join(process.cwd(), dataDir, dataFileName);
	const fd = Bun.file(dataFilePath);
	const fileExists = await fd.exists();
	if (!fileExists) {
		logger().info(`Fetching file from ${url.href} (dest: ${dataFilePath})`);
		const buf = await fetchCountryData(url);
		if (buf) {
			await extractCountryData(buf, dataFileName);
		}
	}
	return null;
}

logger().info(`Worker Started.`);
self.onmessage = async ({ data }) => {
	if (data.method === "load") {
		logger().info(`Got load method: ${data.country}`);
		const country = COUNTRIES.get(data.country);
		if (country) {
			const countryData = await loadCountryData(country);
			if (countryData) {
				self.postMessage({
					method: "load",
					country: data.country,
					data: countryData,
				});
			}
		}
		process.exit(0);
	}
};
