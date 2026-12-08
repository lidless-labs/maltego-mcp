import { Type, type Static } from "@sinclair/typebox";
import { z } from "zod";
import { createDetachedGraph, type GraphRegistry } from "../server/registry.js";
import type { MaltegoConfig } from "../config.js";
import { rdapLookup, type RdapData } from "../lookups/rdap.js";
import { whoisLookup, type WhoisData } from "../lookups/whois.js";
import { dnsLookup } from "../lookups/dns.js";
import { asnLookup } from "../lookups/asn.js";
import { confineToOutputDir } from "../server/paths.js";
import { jsonToolResult, saveGraphFile } from "./_shared.js";

const Schema = Type.Object(
  {
    domain: Type.String(),
    outputPath: Type.String(),
    overwrite: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type Input = Static<typeof Schema>;

export const mcpInputShape = {
  domain: z.string(),
  outputPath: z.string(),
  overwrite: z.boolean().optional(),
};

export interface ToolDeps { registry: GraphRegistry; config: MaltegoConfig; }

export function createExpandDomainTool(deps: ToolDeps) {
  return {
    name: "maltego_expand_domain",
    label: "maltego: expand domain",
    description: "Build a .mtgx graph around a domain (RDAP with WHOIS fallback + DNS A, AAAA, MX, NS, and TXT records + ASN lookups).",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      const input = raw as Input;
      const g = createDetachedGraph(`expand-domain-${input.domain}`);
      const dE = g.addEntity({ type: "Domain", value: input.domain, properties: {} });
      const linkedNameservers = new Set<string>();
      const linkedMailExchanges = new Set<string>();
      const linkedTxtRecords = new Set<string>();
      const addNameserver = (name: string) => {
        const value = name.trim().toLowerCase().replace(/\.$/, "");
        if (!value) return;
        const nsE = g.ensureEntity({ type: "NSRecord", value, properties: {} });
        if (!linkedNameservers.has(value)) {
          g.addLink({ from: dE.id, to: nsE.id, label: "uses NS", properties: {} });
          linkedNameservers.add(value);
        }
      };

      const [rdap, dns] = await Promise.all([
        rdapLookup(input.domain, deps.config.lookupTimeoutMs),
        dnsLookup(input.domain, deps.config.lookupTimeoutMs),
      ]);
      let registration:
        | { source: "rdap"; data: RdapData }
        | { source: "whois"; data: WhoisData }
        | undefined;
      if (rdap.ok) {
        registration = { source: "rdap", data: rdap.data };
      } else {
        const whois = await whoisLookup(input.domain, deps.config.lookupTimeoutMs);
        if (whois.ok) registration = { source: "whois", data: whois.data };
      }

      if (registration?.data.registrar) {
        const registrar = registration.data.registrar;
        const rE = g.ensureEntity({
          type: "Phrase",
          value: `[registrar] ${registrar}`,
          properties: {
            creationDate: registration.source === "rdap" ? registration.data.events.registration ?? "" : registration.data.creationDate ?? "",
            expiryDate: registration.source === "rdap" ? registration.data.events.expiration ?? "" : registration.data.registryExpiryDate ?? "",
          },
        });
        g.addLink({ from: dE.id, to: rE.id, label: "registered via", properties: {} });
      }
      if (registration) {
        for (const ns of registration.data.nameservers) addNameserver(ns);
      }

      if (dns.ok) {
        for (const ns of dns.data.ns) addNameserver(ns);
        for (const [addresses, type, label] of [
          [dns.data.a, "IPv4Address", "A record"],
          [dns.data.aaaa, "IPv6Address", "AAAA record"],
        ] as const) {
          for (const ip of addresses) {
            const ipE = g.ensureEntity({ type, value: ip, properties: {} });
            g.addLink({ from: dE.id, to: ipE.id, label, properties: {} });
            const asn = await asnLookup(ip, deps.config.lookupTimeoutMs);
            if (asn.ok) {
              const asE = g.ensureEntity({
                type: "AS",
                value: String(asn.data.asn),
                properties: { organization: asn.data.organization ?? "" },
              });
              g.addLink({ from: ipE.id, to: asE.id, label: "AS", properties: {} });
            }
          }
        }
        for (const mx of dns.data.mx) {
          const value = mx.exchange.trim().toLowerCase().replace(/\.$/, "");
          if (!value || linkedMailExchanges.has(value)) continue;
          const mxE = g.ensureEntity({
            type: "MXRecord",
            value,
            properties: { "mxrecord.priority": String(mx.priority) },
          });
          g.addLink({ from: dE.id, to: mxE.id, label: "MX record", properties: {} });
          linkedMailExchanges.add(value);
        }
        for (const txt of dns.data.txt) {
          if (linkedTxtRecords.size >= 10) break;
          const value = txt.slice(0, 200);
          if (!value || linkedTxtRecords.has(value)) continue;
          const txtE = g.ensureEntity({ type: "Phrase", value, properties: {} });
          g.addLink({ from: dE.id, to: txtE.id, label: "TXT record", properties: {} });
          linkedTxtRecords.add(value);
        }
      }

      const outPath = confineToOutputDir(input.outputPath, deps.config.outputDir);
      await saveGraphFile(g, outPath, input.overwrite ?? false);
      return jsonToolResult({ path: outPath, entityCount: g.entityCount(), linkCount: g.linkCount() });
    },
  };
}
