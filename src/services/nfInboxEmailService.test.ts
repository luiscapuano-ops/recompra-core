import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import {
  InMemoryIngestPurchaseStore,
} from '../functions/ingestPurchase.ts';
import {
  createAdminNfInboxRouter,
  createCronNfInboxRouter,
} from '../functions/nfInboxRoutes.ts';
import { parseSefazXmlDocument } from './sefazFiscalDetailsService.ts';
import { InMemoryZeroTouchQueueStore } from './zeroTouchQueueService.ts';
import {
  computeFiscalAccessKeyMod11Digit,
  evaluateEmailAuthenticationHeaders,
  extractOfficialSefazUrlsFromText,
  extractSenderEmailAddress,
  extractValidFiscalAccessKeysFromText,
  extractXmlFilesFromZipBuffer,
  FirestoreNfInboxStore,
  InMemoryNfInboxStore,
  isOfficialSefazUrl,
  NF_INBOX_LABELS,
  pollNfInbox,
  resolveNfInboxConfig,
  selectBestUserCandidateForEmail,
  validateFiscalAccessKeyMod11,
  type GmailMessageFull,
  type NfInboxGmailClient,
} from './nfInboxEmailService.ts';

function buildValidAccessKey(options?: { uf?: string; model?: '55' | '65'; seq?: string }): string {
  const uf = options?.uf ?? '35';
  const model = options?.model ?? '65';
  const seq = (options?.seq ?? '000000123').padStart(9, '0').slice(0, 9);
  const body43 = `${uf}260312345678000199${model}001${seq}112345678`;
  assert.equal(body43.length, 43);
  const dv = computeFiscalAccessKeyMod11Digit(body43);
  return `${body43}${dv}`;
}

function toBase64Url(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function buildMinimalNfeXml(chave44: string, options?: { fantasia?: string; razao?: string }): string {
  const fantasia = options?.fantasia ?? 'Mercado Exemplo Central';
  const razao = options?.razao ?? 'COMERCIO ALIMENTICIO EXEMPLO LTDA';
  return `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe>
    <infNFe Id="NFe${chave44}" versao="4.00">
      <ide>
        <mod>${chave44.slice(20, 22)}</mod>
        <dhEmi>2026-03-15T14:20:00-03:00</dhEmi>
      </ide>
      <emit>
        <CNPJ>12345678000199</CNPJ>
        <xNome>${razao}</xNome>
        <xFant>${fantasia}</xFant>
      </emit>
      <det nItem="1">
        <prod>
          <cProd>1001</cProd>
          <cEAN>7890000001014</cEAN>
          <xProd>ITEM MERCEARIA INTEGRAL 1KG</xProd>
          <NCM>19059090</NCM>
          <CFOP>5102</CFOP>
          <uCom>UN</uCom>
          <qCom>2.0000</qCom>
          <vUnCom>12.50</vUnCom>
          <vProd>25.00</vProd>
          <vDesc>2.00</vDesc>
        </prod>
      </det>
      <det nItem="2">
        <prod>
          <cProd>9999</cProd>
          <cEAN>SEM GTIN</cEAN>
          <xProd>SACOLA PLASTICA RETORNAVEL</xProd>
          <NCM>39232190</NCM>
          <CFOP>5102</CFOP>
          <uCom>UN</uCom>
          <qCom>1.0000</qCom>
          <vUnCom>0.25</vUnCom>
          <vProd>0.25</vProd>
        </prod>
      </det>
      <total>
        <ICMSTot>
          <vProd>25.25</vProd>
          <vDesc>2.00</vDesc>
          <vNF>23.25</vNF>
        </ICMSTot>
      </total>
    </infNFe>
  </NFe>
</nfeProc>`;
}

/**
 * Monta um arquivo ZIP padrão (PK\x03\x04 + Central Directory + EOCD) usando apenas `node:zlib`.
 */
function buildTestZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.from(entry.content, 'utf8');
    const useDeflate = entry.deflate !== false;
    const compBuf = useDeflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14); // crc32 ignored by extractor
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

class FakeGmailClient implements NfInboxGmailClient {
  readonly messages = new Map<string, GmailMessageFull>();
  readonly attachments = new Map<string, Buffer>();
  readonly unreadIds: string[] = [];
  readonly labelsApplied: Array<{ messageId: string; labelName: string }> = [];

  addMessage(msg: GmailMessageFull, extraAttachments?: Record<string, Buffer>): void {
    this.messages.set(msg.id, msg);
    if (!this.unreadIds.includes(msg.id)) {
      this.unreadIds.push(msg.id);
    }
    for (const [attId, buf] of Object.entries(extraAttachments ?? {})) {
      this.attachments.set(`${msg.id}:${attId}`, buf);
    }
  }

  async listUnreadMessageIds(maxResults: number): Promise<string[]> {
    return this.unreadIds.slice(0, maxResults);
  }

  async getMessage(messageId: string): Promise<GmailMessageFull> {
    const msg = this.messages.get(messageId);
    if (!msg) throw new Error(`Mensagem ${messageId} não encontrada no mock.`);
    return msg;
  }

  async getAttachmentBuffer(messageId: string, attachmentId: string): Promise<Buffer> {
    return this.attachments.get(`${messageId}:${attachmentId}`) ?? Buffer.alloc(0);
  }

  async applyLabelAndMarkRead(messageId: string, labelName: string): Promise<string | null> {
    this.labelsApplied.push({ messageId, labelName });
    const idx = this.unreadIds.indexOf(messageId);
    if (idx >= 0) this.unreadIds.splice(idx, 1);
    return labelName;
  }
}

function createSampleTaxonomySeed(): Record<string, Record<string, unknown>> {
  return {
    mercearia_graos: {
      product_type_key: 'mercearia_graos',
      categoria_macro: 'Mercearia',
      subcategoria: 'Grãos e Cereais',
      produto_generico: 'Item Mercearia Integral',
      product_type_label: 'Item Mercearia Integral',
      onde_guardamos_efetivo: 'Despensa/Armário',
      active: true,
    },
  };
}

test('1) Boot opcional: resolveNfInboxConfig e pollNfInbox nunca travam quando NF_INBOX_* estão ausentes', async () => {
  const cfg = resolveNfInboxConfig({});
  assert.equal(cfg.configured, false);
  assert.equal(cfg.inboxEmail, 'nf.recompra@gmail.com');
  assert.deepEqual(cfg.missingEnvVars, [
    'NF_INBOX_CLIENT_ID',
    'NF_INBOX_CLIENT_SECRET',
    'NF_INBOX_REFRESH_TOKEN',
  ]);

  const store = new InMemoryNfInboxStore();
  const poll = await pollNfInbox({ trigger: 'manual' }, { envSource: {}, store });
  assert.equal(poll.ok, true);
  assert.equal(poll.configured, false);
  assert.equal(poll.messages_scanned, 0);
  assert.equal(store.state?.last_poll_status, 'unconfigured');
});

test('2) Validação Módulo 11, extração de remetente, URL SEFAZ allowlist (anti-SSRF) e ZIP nativo', () => {
  const validNfce = buildValidAccessKey({ uf: '35', model: '65', seq: '000001001' });
  const validNfe = buildValidAccessKey({ uf: '33', model: '55', seq: '000002002' });
  const badDv = `${validNfce.slice(0, 43)}${(Number(validNfce[43]) + 1) % 10}`;
  const badModel = `${validNfce.slice(0, 20)}99${validNfce.slice(22)}`;

  assert.equal(validateFiscalAccessKeyMod11(validNfce), validNfce);
  assert.equal(validateFiscalAccessKeyMod11(validNfe), validNfe);
  assert.equal(validateFiscalAccessKeyMod11(badDv), null);
  assert.equal(validateFiscalAccessKeyMod11(badModel), null);

  assert.equal(extractSenderEmailAddress('Cliente Teste <Cliente.Teste@Example.com>'), 'cliente.teste@example.com');

  assert.equal(
    isOfficialSefazUrl(`https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${validNfce}|2|1|1|abc`),
    true,
  );
  assert.equal(isOfficialSefazUrl('http://127.0.0.1/nfce'), false);
  assert.equal(isOfficialSefazUrl('https://evil.example.com/nfce.fazenda.sp.gov.br'), false);

  const text = `Veja sua nota em https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica?p=${validNfce}|2|1 ou https://evil.example.com/fake e chave ${validNfe.replace(/(.{4})/g, '$1 ')}`;
  const urls = extractOfficialSefazUrlsFromText(text);
  assert.equal(urls.length, 1);
  assert.ok(urls[0]?.includes('fazenda.sp.gov.br'));

  const keys = extractValidFiscalAccessKeysFromText(text);
  assert.ok(keys.includes(validNfce));
  assert.ok(keys.includes(validNfe));

  // ZIP nativo com path traversal ignorado + XML fiscal extraído
  const xmlText = buildMinimalNfeXml(validNfe);
  const zipBuf = buildTestZip([
    { name: '../evil.xml', content: xmlText },
    { name: 'notas/nota_fiscal.xml', content: xmlText },
    { name: 'leia-me.txt', content: 'texto comum' },
  ]);
  const extracted = extractXmlFilesFromZipBuffer(zipBuf);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]?.filename, 'notas/nota_fiscal.xml');

  const parsedXml = parseSefazXmlDocument(extracted[0]!.content);
  assert.equal(parsedXml.accessKey44, validNfe);
  assert.equal(parsedXml.displayName, 'Mercado Exemplo Central');
  assert.equal(parsedXml.items.length, 1); // sacola descartada
  assert.equal(parsedXml.discardedBagsCount, 1);
});

test('3) Anti-spoofing (SPF/DKIM fail -> Quarentena) e remetente não cadastrado não bloqueiam lote', async () => {
  const authFail = evaluateEmailAuthenticationHeaders([
    { name: 'Authentication-Results', value: 'mx.google.com; spf=fail; dkim=fail; dmarc=fail' },
  ]);
  assert.equal(authFail.rejectedSpoofing, true);

  const authPass = evaluateEmailAuthenticationHeaders([
    { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@example.com; spf=pass' },
  ]);
  assert.equal(authPass.rejectedSpoofing, false);
  assert.equal(authPass.verdict, 'pass');

  const chaveXml = buildValidAccessKey({ uf: '35', model: '55', seq: '000003003' });
  const xmlContent = buildMinimalNfeXml(chaveXml);

  const inboxStore = new InMemoryNfInboxStore();
  inboxStore.registerUser('uid_alice', 'alice@example.com');

  const ingestStore = new InMemoryIngestPurchaseStore({
    productTaxonomy: createSampleTaxonomySeed(),
  });

  const gmail = new FakeGmailClient();
  // Mensagem 1: spoofing -> quarentena
  gmail.addMessage({
    id: 'msg_spoof_1',
    payload: {
      headers: [
        { name: 'From', value: 'alice@example.com' },
        { name: 'Subject', value: 'NF falsa' },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=fail; dkim=fail' },
      ],
      parts: [
        {
          filename: 'nota.xml',
          mimeType: 'application/xml',
          body: { data: toBase64Url(xmlContent) },
        },
      ],
    },
  });

  // Mensagem 2: remetente não cadastrado
  gmail.addMessage({
    id: 'msg_unknown_2',
    payload: {
      headers: [
        { name: 'From', value: 'desconhecido@example.com' },
        { name: 'Subject', value: 'Minha nota' },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=pass; dkim=pass' },
      ],
      parts: [
        {
          filename: 'nota.xml',
          mimeType: 'application/xml',
          body: { data: toBase64Url(xmlContent) },
        },
      ],
    },
  });

  // Mensagem 3: válida de alice@example.com com XML
  gmail.addMessage({
    id: 'msg_valid_3',
    payload: {
      headers: [
        { name: 'From', value: 'Alice <ALICE@example.com>' },
        { name: 'Subject', value: 'Enc: NF-e compra da semana' },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=pass; dkim=pass; dmarc=pass' },
      ],
      parts: [
        {
          filename: 'nfe.xml',
          mimeType: 'application/xml',
          body: { data: toBase64Url(xmlContent) },
        },
      ],
    },
  });

  const drainedUids: string[] = [];
  const res = await pollNfInbox(
    { trigger: 'cron', drainZeroTouch: true },
    {
      store: inboxStore,
      ingestStore,
      gmailClient: gmail,
      ingestOptions: {
        enableAiFallback: false,
        zeroTouchQueueStore: new InMemoryZeroTouchQueueStore(),
      },
      drainZeroTouchQueueFn: async (opts) => {
        if (opts?.uid) drainedUids.push(opts.uid);
        return {
          ok: true,
          claimed_count: 1,
          completed_count: 1,
          failed_count: 0,
          jobs: [],
        };
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.messages_scanned, 3);
  assert.equal(res.rejected_spoofing, 1);
  assert.equal(res.unmatched_sender, 1);
  assert.equal(res.processed, 1);
  assert.deepEqual(drainedUids, ['uid_alice']);

  assert.equal(
    gmail.labelsApplied.find((l) => l.messageId === 'msg_spoof_1')?.labelName,
    NF_INBOX_LABELS.quarantine,
  );
  assert.equal(
    gmail.labelsApplied.find((l) => l.messageId === 'msg_unknown_2')?.labelName,
    NF_INBOX_LABELS.unmatchedSender,
  );
  assert.equal(
    gmail.labelsApplied.find((l) => l.messageId === 'msg_valid_3')?.labelName,
    NF_INBOX_LABELS.processed,
  );

  const savedCompra = await ingestStore.getUserPurchase('uid_alice', `compra_gmail_${chaveXml}`);
  assert.ok(savedCompra, 'Compra XML deve ser persistida em users/{uid}/compras');
  assert.equal(savedCompra.estabelecimento, 'Mercado Exemplo Central');
});

test('4) Cascata completa: ZIP+XML, URL NFC-e SP (Passo 0 Infosimples), PDF/Imagem via Gemini mock e dupla idempotência (incluindo compra_qr_)', async () => {
  const chaveZip = buildValidAccessKey({ uf: '35', model: '55', seq: '000004004' });
  const chaveNfce = buildValidAccessKey({ uf: '35', model: '65', seq: '000005005' });
  const chaveAlreadyQr = buildValidAccessKey({ uf: '35', model: '65', seq: '000006006' });

  const inboxStore = new InMemoryNfInboxStore();
  inboxStore.registerUser('uid_bob', 'bob@example.com');

  const ingestStore = new InMemoryIngestPurchaseStore({
    productTaxonomy: createSampleTaxonomySeed(),
    purchasesByUser: {
      uid_bob: {
        // Simula nota já importada antes pelo QR Code sem campo chave_acesso explícito
        [`compra_qr_${chaveAlreadyQr}`]: {
          origem: 'QR_Code',
          estabelecimento: 'Mercado Anterior',
          data: '2026-03-10T10:00:00Z',
          itens: [{ descricao: 'ITEM ANTERIOR', quantidade: 1 }],
        },
      },
    },
  });

  const gmail = new FakeGmailClient();

  // 4A: Anexo ZIP com XML
  const zipBuf = buildTestZip([
    { name: 'nf_pack.xml', content: buildMinimalNfeXml(chaveZip, { fantasia: 'Empório ZIP' }) },
  ]);
  gmail.addMessage(
    {
      id: 'msg_zip_1',
      payload: {
        headers: [
          { name: 'From', value: 'bob@example.com' },
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass' },
        ],
        parts: [
          {
            filename: 'documentos.zip',
            mimeType: 'application/zip',
            body: { attachmentId: 'att_zip_1', size: zipBuf.length },
          },
        ],
      },
    },
    { att_zip_1: zipBuf },
  );

  // 4B: URL NFC-e SP no corpo -> dispara Passo 0 Infosimples mock via source='gmail'
  gmail.addMessage({
    id: 'msg_sefaz_url_2',
    payload: {
      headers: [
        { name: 'From', value: 'bob@example.com' },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=pass' },
      ],
      parts: [
        {
          mimeType: 'text/plain',
          body: {
            data: toBase64Url(
              `Segue cupom fiscal: https://www.nfce.fazenda.sp.gov.br/NFCeConsultaPublica/Paginas/ConsultaQRCode.aspx?p=${chaveNfce}|2|1|1|abcd`,
            ),
          },
        },
      ],
    },
  });

  // 4C: Imagem PNG -> Gemini media OCR mock
  gmail.addMessage(
    {
      id: 'msg_img_ocr_3',
      payload: {
        headers: [
          { name: 'From', value: 'bob@example.com' },
          { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass' },
        ],
        parts: [
          {
            filename: 'cupom_foto.png',
            mimeType: 'image/png',
            body: { attachmentId: 'att_png_1', size: 128 },
          },
        ],
      },
    },
    { att_png_1: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  );

  // 4D: E-mail com nota já existente via QR Code (`compra_qr_<chaveAlreadyQr>`)
  gmail.addMessage({
    id: 'msg_dup_qr_4',
    payload: {
      headers: [
        { name: 'From', value: 'bob@example.com' },
        { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass' },
      ],
      parts: [
        {
          mimeType: 'text/plain',
          body: { data: toBase64Url(`Chave da minha nota repetida: ${chaveAlreadyQr}`) },
        },
      ],
    },
  });

  let infosimplesCalled = 0;
  let geminiOcrCalled = 0;

  const firstPoll = await pollNfInbox(
    { trigger: 'manual', drainZeroTouch: false },
    {
      store: inboxStore,
      ingestStore,
      gmailClient: gmail,
      extractMediaWithGemini: async () => {
        geminiOcrCalled += 1;
        return {
          is_fiscal_receipt: true,
          chave_acesso: null,
          estabelecimento: 'Padaria Fotografia',
          cnpj_emissor: '11222333000181',
          data_emissao: '2026-03-16T09:15:00-03:00',
          valor_total: 18.9,
          itens: [
            {
              descricao: 'PAO ARTESANAL INTEGRAL 500G',
              quantidade: 1,
              unidade: 'UN',
              valor_unitario: 18.9,
              valor_total: 18.9,
            },
          ],
        };
      },
      ingestOptions: {
        enableAiFallback: false,
        zeroTouchQueueStore: new InMemoryZeroTouchQueueStore(),
        extractSefazHeadless: async () => ({
          ok: false,
          fallbackUsed: false,
          unavailableBrowser: false,
          reason: 'sem resposta publica',
          accessKey: chaveNfce,
          portal: 'sefaz_sp',
          sourceMode: null,
          navigatedToTabs: false,
          emitterCnpj: null,
          emitterName: null,
          items: [],
          allItems: [],
          discardedBagsCount: 0,
          blockedRequestsCount: 0,
          stepsTrace: [],
        }),
        fetchInfosimples: async (accessKey) => {
          infosimplesCalled += 1;
          const item = {
            itemIndex: 1,
            xProd: 'BEBIDA LACTEA INTEGRAL 1L',
            cProd: '2001',
            cEAN: '7890000002028',
            cEANTrib: '7890000002028',
            gtin: '7890000002028',
            ncm: '04012010',
            cest: null,
            cfop: '5102',
            uCom: 'UN',
            qCom: 3,
            vUnCom: 5.0,
            vProd: 15.0,
            vDesc: 0,
            vNet: 15.0,
            vUnNet: 5.0,
            discardedAsCheckoutBag: false,
          };
          return {
            ok: true,
            skippedReason: null,
            code: 200,
            codeMessage: 'OK',
            httpStatus: 200,
            accessKey,
            emitter: {
              nomeFantasia: 'Mercado Via Infosimples',
              razaoSocial: 'MERCADO VIA INFOSIMPLES LTDA',
              displayName: 'Mercado Via Infosimples',
              cnpj: '12345678000199',
              endereco: null,
              bairro: null,
              municipio: 'SAO PAULO',
              uf: 'SP',
              cep: null,
            },
            receipt: {
              dataEmissao: '2026-03-15T18:00:00-03:00',
              valorTotal: 15.0,
              valorDescontos: 0,
              valorProdutos: 15.0,
              numero: '5005',
              serie: '1',
              modelo: '65',
            },
            items: [item],
            allItems: [item],
            discardedBagsCount: 0,
            error: null,
          };
        },
      },
    },
  );

  assert.equal(firstPoll.ok, true);
  assert.equal(firstPoll.processed, 3);
  assert.equal(firstPoll.duplicates, 1);
  assert.equal(firstPoll.errors, 0);
  assert.equal(infosimplesCalled, 1, 'Passo 0 Infosimples deve rodar para URL NFC-e SP via gmail');
  assert.equal(geminiOcrCalled, 1, 'Gemini media OCR deve rodar para anexo PNG');

  assert.equal(
    firstPoll.details.find((d) => d.gmail_message_id === 'msg_zip_1')?.extraction_method,
    'zip_xml_attachment',
  );
  assert.equal(
    firstPoll.details.find((d) => d.gmail_message_id === 'msg_sefaz_url_2')?.extraction_method,
    'sefaz_url',
  );
  assert.equal(
    firstPoll.details.find((d) => d.gmail_message_id === 'msg_img_ocr_3')?.extraction_method,
    'gemini_media_ocr',
  );
  assert.equal(
    firstPoll.details.find((d) => d.gmail_message_id === 'msg_dup_qr_4')?.status,
    'duplicate_receipt',
  );
  assert.equal(
    gmail.labelsApplied.find((l) => l.messageId === 'msg_dup_qr_4')?.labelName,
    NF_INBOX_LABELS.duplicate,
  );
  assert.equal(
    await ingestStore.getUserPurchase('uid_bob', `compra_gmail_${chaveAlreadyQr}`),
    null,
    'Não deve duplicar nota já importada via QR Code',
  );

  // Re-polling com a mesma mensagem marcada como UNREAD novamente -> skipped_already_handled
  gmail.unreadIds.push('msg_zip_1');
  const secondPoll = await pollNfInbox(
    { trigger: 'cron', drainZeroTouch: false },
    { store: inboxStore, ingestStore, gmailClient: gmail },
  );
  assert.equal(secondPoll.ok, true);
  assert.equal(secondPoll.skipped_already_handled, 1);
  assert.equal(secondPoll.processed, 0);
});

test('5) Segurança das rotas HTTP (/api/admin/nf-inbox/* e /api/cron/poll-nf-inbox): 401, 403 e 200', async () => {
  const store = new InMemoryNfInboxStore();
  const deps = {
    apiToken: 'test-admin-token-xyz',
    cronSecret: 'test-cron-secret-xyz',
    envSource: {},
    store,
    listAdminUsers: async () => [
      { email: 'admin@example.com', role: 'super_admin', active: true },
      { email: 'viewer@example.com', role: 'viewer', active: true },
    ],
  };

  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminNfInboxRouter(deps));
  app.use('/api/cron', createCronNfInboxRouter(deps));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1) Admin status sem Bearer -> 401
    const r401 = await fetch(`${baseUrl}/api/admin/nf-inbox/status`);
    assert.equal(r401.status, 401);

    // 2) Admin status com Bearer mas perfil viewer -> 403
    const r403 = await fetch(`${baseUrl}/api/admin/nf-inbox/status`, {
      headers: {
        Authorization: 'Bearer test-admin-token-xyz',
        'x-admin-email': 'viewer@example.com',
      },
    });
    assert.equal(r403.status, 403);

    // 3) Admin status com Bearer + super_admin -> 200
    const r200 = await fetch(`${baseUrl}/api/admin/nf-inbox/status`, {
      headers: {
        Authorization: 'Bearer test-admin-token-xyz',
        'x-admin-email': 'admin@example.com',
      },
    });
    assert.equal(r200.status, 200);
    const statusJson = (await r200.json()) as { ok: boolean; config: { configured: boolean } };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.config.configured, false);

    // 4) Cron poll sem X-Cron-Secret -> 401
    const c401 = await fetch(`${baseUrl}/api/cron/poll-nf-inbox`, { method: 'POST' });
    assert.equal(c401.status, 401);

    // 5) Cron poll com X-Cron-Secret válido -> 200 (modo unconfigured gracioso)
    const c200 = await fetch(`${baseUrl}/api/cron/poll-nf-inbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'test-cron-secret-xyz',
      },
      body: JSON.stringify({ max_messages: 5 }),
    });
    assert.equal(c200.status, 200);
    const cronJson = (await c200.json()) as { ok: boolean; configured: boolean };
    assert.equal(cronJson.ok, true);
    assert.equal(cronJson.configured, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('6) Desempate determinístico por histórico ativo quando há múltiplos docs em users com o mesmo email', async () => {
  // 6A) Critérios de ordenação pura: (a) compras > (b) household_profile/metricas_previsoes > (c) atividade recente
  assert.equal(
    selectBestUserCandidateForEmail([
      {
        uid: 'aaa_empty_recent',
        purchasesCount: 0,
        hasHouseholdProfile: false,
        metricsCount: 0,
        lastActivityMs: Date.parse('2026-12-13T20:00:00Z'),
      },
      {
        uid: 'zzz_active_history',
        purchasesCount: 15,
        hasHouseholdProfile: true,
        metricsCount: 80,
        lastActivityMs: Date.parse('2026-12-10T10:00:00Z'),
      },
    ])?.uid,
    'zzz_active_history',
  );

  assert.equal(
    selectBestUserCandidateForEmail([
      {
        uid: 'aaa_no_profile',
        purchasesCount: 0,
        hasHouseholdProfile: false,
        metricsCount: 0,
        lastActivityMs: Date.parse('2026-12-13T20:00:00Z'),
      },
      {
        uid: 'bbb_with_profile_metrics',
        purchasesCount: 0,
        hasHouseholdProfile: true,
        metricsCount: 42,
        lastActivityMs: Date.parse('2026-12-01T10:00:00Z'),
      },
    ])?.uid,
    'bbb_with_profile_metrics',
  );

  assert.equal(
    selectBestUserCandidateForEmail([
      {
        uid: 'aaa_older_login',
        purchasesCount: 0,
        hasHouseholdProfile: true,
        metricsCount: 10,
        lastActivityMs: Date.parse('2026-12-01T10:00:00Z'),
      },
      {
        uid: 'zzz_newer_login',
        purchasesCount: 0,
        hasHouseholdProfile: true,
        metricsCount: 10,
        lastActivityMs: Date.parse('2026-12-13T18:00:00Z'),
      },
    ])?.uid,
    'zzz_newer_login',
  );

  // 6B) FirestoreNfInboxStore.findUserUidByEmail com 2 documentos em users para o mesmo email:
  //     1º documento vazio retornado pelo Firestore + 2º documento com histórico real de compras
  interface FakeUserDoc {
    id: string;
    data: Record<string, unknown>;
    subcollections: Record<string, number>;
  }
  const fakeUsers: FakeUserDoc[] = [
    {
      id: '000_legacy_empty_uid',
      data: {
        email: 'cliente.duplicado@example.com',
        updated_at: '2026-12-13T21:00:00Z',
      },
      subcollections: {
        compras: 0,
        metricas_previsoes: 0,
        household_profile: 0,
      },
    },
    {
      id: '999_primary_active_uid',
      data: {
        email: 'cliente.duplicado@example.com',
        updated_at: '2026-12-12T10:00:00Z',
      },
      subcollections: {
        compras: 15,
        metricas_previsoes: 92,
        household_profile: 1,
      },
    },
    // Caso adicional: 1 doc lowercase vazio + 1 doc mixed-case com compras
    {
      id: '001_lowercase_empty',
      data: {
        email: 'misto@example.com',
        updated_at: '2026-12-13T21:00:00Z',
      },
      subcollections: {
        compras: 0,
        metricas_previsoes: 0,
        household_profile: 0,
      },
    },
    {
      id: '998_mixedcase_active',
      data: {
        email: 'Misto@Example.com',
        updated_at: '2026-12-11T09:00:00Z',
      },
      subcollections: {
        compras: 7,
        metricas_previsoes: 30,
        household_profile: 1,
      },
    },
  ];

  const makeSnap = (docs: FakeUserDoc[]) => ({
    empty: docs.length === 0,
    size: docs.length,
    docs: docs.map((u) => ({ id: u.id, data: () => u.data })),
  });

  const fakeDb = {
    collection(name: string) {
      assert.equal(name, 'users');
      return {
        where(field: string, op: string, value: string) {
          assert.equal(field, 'email');
          assert.equal(op, '==');
          return {
            limit() {
              return {
                async get() {
                  return makeSnap(fakeUsers.filter((u) => u.data.email === value));
                },
              };
            },
          };
        },
        limit() {
          return {
            async get() {
              return makeSnap(fakeUsers);
            },
          };
        },
        doc(uid: string) {
          const found = fakeUsers.find((u) => u.id === uid);
          return {
            collection(subName: string) {
              const count = found?.subcollections[subName] ?? 0;
              return {
                count() {
                  return {
                    async get() {
                      return { data: () => ({ count }) };
                    },
                  };
                },
                limit() {
                  return {
                    async get() {
                      return { size: count, empty: count === 0, docs: [] };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const loggedMessages: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    loggedMessages.push(args.map(String).join(' '));
  };

  try {
    const firestoreStore = new FirestoreNfInboxStore(fakeDb as unknown as import('firebase-admin/firestore').Firestore);

    // 1) Mesmo email exato com 2 documentos -> deve ignorar o 1º vazio e escolher o de histórico ativo
    const resolvedExact = await firestoreStore.findUserUidByEmail('cliente.duplicado@example.com');
    assert.equal(resolvedExact, '999_primary_active_uid');
    assert.ok(
      loggedMessages.some(
        (m) =>
          m.includes('Múltiplos cadastros em users') &&
          m.includes('cliente.duplicado@example.com') &&
          m.includes('999_primary_active_uid'),
      ),
      'Deve registrar log explícito indicando os candidatos e o uid principal escolhido',
    );

    // 2) Email com 1 doc lowercase vazio + 1 doc mixed-case com compras -> deve escolher o de histórico ativo
    const resolvedMixed = await firestoreStore.findUserUidByEmail('Misto@Example.com');
    assert.equal(resolvedMixed, '998_mixedcase_active');
  } finally {
    console.info = origInfo;
  }

  // 6C) InMemoryNfInboxStore + pollNfInbox: com 2 cadastros no mesmo email, compra vai para o cadastro ativo
  const chaveDup = buildValidAccessKey({ uf: '35', model: '55', seq: '000009009' });
  const inboxStore = new InMemoryNfInboxStore();
  inboxStore.registerUser('uid_vazio_primeiro', 'familia@example.com', {
    purchasesCount: 0,
    hasHouseholdProfile: false,
    metricsCount: 0,
    lastActivityMs: Date.parse('2026-12-13T21:00:00Z'),
  });
  inboxStore.registerUser('uid_ativo_segundo', 'familia@example.com', {
    purchasesCount: 12,
    hasHouseholdProfile: true,
    metricsCount: 65,
    lastActivityMs: Date.parse('2026-12-12T12:00:00Z'),
  });

  const ingestStore = new InMemoryIngestPurchaseStore({
    productTaxonomy: createSampleTaxonomySeed(),
  });
  const gmail = new FakeGmailClient();
  gmail.addMessage({
    id: 'msg_tiebreak_1',
    payload: {
      headers: [
        { name: 'From', value: 'familia@example.com' },
        { name: 'Authentication-Results', value: 'mx.google.com; spf=pass; dkim=pass' },
      ],
      parts: [
        {
          filename: 'nfe.xml',
          mimeType: 'application/xml',
          body: { data: toBase64Url(buildMinimalNfeXml(chaveDup)) },
        },
      ],
    },
  });

  const pollRes = await pollNfInbox(
    { trigger: 'manual', drainZeroTouch: false },
    {
      store: inboxStore,
      ingestStore,
      gmailClient: gmail,
      ingestOptions: {
        enableAiFallback: false,
        zeroTouchQueueStore: new InMemoryZeroTouchQueueStore(),
      },
    },
  );

  assert.equal(pollRes.processed, 1);
  assert.equal(pollRes.details[0]?.uid, 'uid_ativo_segundo');
  assert.ok(await ingestStore.getUserPurchase('uid_ativo_segundo', `compra_gmail_${chaveDup}`));
  assert.equal(await ingestStore.getUserPurchase('uid_vazio_primeiro', `compra_gmail_${chaveDup}`), null);
});

