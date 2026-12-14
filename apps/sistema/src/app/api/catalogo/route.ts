import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@cleci/db";
import { safeEqual, rateLimit } from "@/server/security";
import { env } from "@/env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Catálogo para o agente de WhatsApp (projeto Agente SDR), máquina-a-máquina.
 *
 * Só sai o que já é público na vitrine (produtos ativos, fotos, tamanhos,
 * códigos). Preço fica de fora DE PROPÓSITO: a Cleci decidiu que o agente não
 * informa valor — sem o dado aqui, o agente não tem como vazar um preço.
 * Clientes, vendas e a tabela de preços do orçamento nunca passam por aqui.
 *
 * Protegido por chave própria (CATALOGO_API_KEY), separada da INGEST_API_KEY:
 * revogar o agente não pode derrubar o checkout do site.
 */

const VIDEO = /\.(mp4|webm|mov|m4v)(\?.*)?$/i;
// Foto guardada no banco: o agente pede em JPG (?f=jpg), porque o WhatsApp às
// vezes entrega webp como figurinha em vez de foto.
const FOTO_DO_BANCO = /^\/media\/[a-z0-9]{20,40}\.(webp|jpg|jpeg|png|avif)$/;

function chaveValida(req: NextRequest): boolean {
  const esperada = process.env.CATALOGO_API_KEY;
  const recebida = req.headers.get("x-api-key");
  if (!esperada || esperada.length < 16 || !recebida) return false;
  return safeEqual(recebida, esperada);
}

/** Endereço absoluto da foto; vídeo e vazio saem como null. */
function fotoAbsoluta(url: unknown): string | null {
  if (typeof url !== "string" || !url.trim() || VIDEO.test(url)) return null;
  const painel = env.SISTEMA_URL.replace(/\/$/, "");
  // O banco guarda tanto "/media/x.webp" quanto o endereço completo do painel.
  const u = url.trim().startsWith(`${painel}/media/`) ? url.trim().slice(painel.length) : url.trim();
  if (FOTO_DO_BANCO.test(u)) return `${painel}${u}?f=jpg`;
  if (/^https:\/\//i.test(u)) return u;
  return null; // caminho relativo de arquivo estático antigo: não tem dono fora do site
}

function textos(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && Boolean(s.trim())) : [];
}

function texto(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function bordas(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((b) => {
    if (!b || typeof b !== "object") return [];
    const v = b as Record<string, unknown>;
    const nome = texto(v.name);
    if (!nome) return [];
    return [{ nome, codigo: texto(v.code), foto: fotoAbsoluta(v.image) }];
  });
}

function variantes(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const v = x as Record<string, unknown>;
    const nome = texto(v.name);
    if (!nome) return [];
    return [
      {
        nome,
        descricao: texto(v.description) ?? texto(v.note),
        tamanhos: textos(v.sizes),
        codigos: textos(v.codes),
        foto: fotoAbsoluta(v.image),
      },
    ];
  });
}

export async function GET(req: NextRequest) {
  if (!chaveValida(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (!rateLimit(`catalogo:${ip}`, 20, 60_000)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  const produtos = await prisma.product.findMany({
    where: { active: true },
    orderBy: [{ categoryId: "asc" }, { position: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      title: true,
      description: true,
      imageUrl: true,
      gallery: true,
      sizes: true,
      codes: true,
      code: true,
      borders: true,
      variants: true,
      updatedAt: true,
      category: { select: { name: true } },
      subcategory: { select: { name: true } },
    },
  });

  // Foto por código (tamanho) mora na tabela de preços — só a foto sai daqui.
  const codigos = new Set(
    produtos.flatMap((p) => [
      p.code ?? "",
      ...p.codes,
      ...variantes(p.variants).flatMap((v) => v.codigos),
    ]).map((c) => c.trim()).filter(Boolean),
  );
  const fotosCodigo = codigos.size
    ? await prisma.priceItem.findMany({
        where: { code: { in: [...codigos] }, imageUrl: { not: null } },
        select: { code: true, imageUrl: true },
      })
    : [];
  const fotoDoCodigo = new Map(fotosCodigo.map((i) => [i.code, fotoAbsoluta(i.imageUrl)]));

  const site = env.SITE_URL.replace(/\/$/, "");

  return NextResponse.json(
    {
      geradoEm: new Date().toISOString(),
      produtos: produtos.map((p) => {
        const vs = variantes(p.variants);
        const meusCodigos = [p.code ?? "", ...p.codes, ...vs.flatMap((v) => v.codigos)]
          .map((c) => c.trim())
          .filter(Boolean);
        return {
          id: p.id,
          categoria: p.category.name,
          subtipo: p.subcategory?.name ?? null,
          titulo: p.title,
          descricao: p.description,
          tamanhos: p.sizes,
          codigos: p.codes,
          codigoPrincipal: p.code,
          fotos: [...new Set([p.imageUrl, ...p.gallery].map(fotoAbsoluta).filter((f): f is string => !!f))],
          bordas: bordas(p.borders),
          variantes: vs,
          fotosPorCodigo: Object.fromEntries(
            [...new Set(meusCodigos)].flatMap((c) => {
              const f = fotoDoCodigo.get(c);
              return f ? [[c, f]] : [];
            }),
          ),
          link: `${site}/produto/${p.id}`,
          atualizadoEm: p.updatedAt.toISOString(),
        };
      }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
