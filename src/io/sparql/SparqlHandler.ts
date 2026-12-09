import { Catalog } from "./Catalog";
import { UrlFetcher } from "../UrlFetcher";

export interface SparqlHandlerIfc {
  executeSparql(
    sparql: string,
    callback: (data: any) => void,
    errorCallback?: (error: any) => void,
  ): void;
}

export class SparqlHandlerFactory {
  protected lang: string;
  protected localCacheDataTtl: any;
  protected extraHeaders: Map<string, string>;
  protected customizedSparqlHandler?: SparqlHandlerIfc | undefined;
  protected catalog?: Catalog | undefined;

  constructor(
    lang: string,
    localCacheDataTtl: any,
    extraHeaders: Map<string, string>,
    customizedSparqlHandler?: SparqlHandlerIfc,
    catalog?: Catalog,
  ) {
    this.lang = lang;
    this.localCacheDataTtl = localCacheDataTtl;
    this.extraHeaders = extraHeaders;
    this.customizedSparqlHandler = customizedSparqlHandler;
    this.catalog = catalog;
  }

  buildSparqlHandler(endpoints: string[]): SparqlHandlerIfc {
    // if customized handler, use it
    if (this.customizedSparqlHandler) {
      return this.customizedSparqlHandler;
    }

    const urlFetcher = new UrlFetcher(
      this.localCacheDataTtl,
      this.extraHeaders,
    );

    // if more than one endpoint
    if (endpoints.length > 1) {
      if (!this.catalog) {
        throw new Error("Cannot use multiple endpoints without a catalog");
      }
      // extract selected endpoints from full catalog
      let subCatalog = this.catalog!.extractSubCatalog(endpoints);
      return new MultipleSparqlHandler(urlFetcher, subCatalog, this.lang);
    } else {
      // only one single source
      return SparqlHandlerFactory.buildSingleSparqlHandler(
        urlFetcher,
        endpoints[0] as string,
      );
    }
  }
  static buildSingleSparqlHandler(
    urlFetcher: UrlFetcher,
    source: string,
  ): SparqlHandlerIfc {
    if (ReteSparqlHandler.isReteSource(source)) {
      return ReteSparqlHandler.forFile(source);
    }
    return new EndpointSparqlHandler(urlFetcher, source);
  }
}

/**
 * Executes a SPARQL query against a remote endpoint at a known URL
 */
export class EndpointSparqlHandler implements SparqlHandlerIfc {
  urlFetcher: UrlFetcher;
  sparqlEndpointUrl: any;

  constructor(urlFetcher: UrlFetcher, sparqlEndpointUrl: any) {
    (this.urlFetcher = urlFetcher),
      (this.sparqlEndpointUrl = sparqlEndpointUrl);
  }

  buildUrl(sparql: string): string {
    var separator = this.sparqlEndpointUrl.indexOf("?") > 0 ? "&" : "?";

    var url = this.sparqlEndpointUrl + separator + this.buildParameters(sparql);

    return url;
  }

  buildParameters(sparql: string): string {
    return "query=" + encodeURIComponent(sparql) + "&format=json";
  }

  executeSparqlPost(
    sparql: string,
    callback: (data: {}) => void,
    errorCallback?: (error: any) => void,
  ): void {
    let url = this.sparqlEndpointUrl;

    const headers = new Headers();
    headers.append("Content-Type", "application/x-www-form-urlencoded");
    headers.append("Accept", "application/sparql-results+json,*/*;q=0.9");

    return this.urlFetcher.fetchUrlWithParameters(
      url,
      {
        method: "POST",
        body: this.buildParameters(sparql),
        headers: headers,
      },
      callback,
      errorCallback,
    );
  }

  executeSparqlGet(
    sparql: string,
    callback: (data: {}) => void,
    errorCallback?: (error: any) => void,
  ): void {
    let url = this.buildUrl(sparql);

    this.urlFetcher.fetchUrl(url, callback, errorCallback);
  }

  executeSparql(
    sparql: string,
    callback: (data: {}) => void,
    errorCallback?: (error: any) => void,
  ): void {
    if (sparql.length < 1024)
      this.executeSparqlGet(sparql, callback, errorCallback);
    else this.executeSparqlPost(sparql, callback, errorCallback);
  }
}

/**
 * Executes a SPARQL query against multiple endpoints
 * and returns the results merged in a single result set
 * with an extra column to express the source
 */
export class MultipleSparqlHandler implements SparqlHandlerIfc {
  urlFetcher: UrlFetcher;
  catalog: Catalog;
  addExtraEndpointColumn: boolean;
  // name of the extra column to add in the result set to express the endpoint
  extraColumnName = "group";
  lang: string;

  constructor(urlFetcher: UrlFetcher, catalog: Catalog, lang: string) {
    (this.urlFetcher = urlFetcher), (this.catalog = catalog);
    this.addExtraEndpointColumn = true;
    this.lang = lang;
  }

  executeSparql(
    sparql: string,
    callback: (data: any) => void,
    errorCallback?: (error: any) => void,
  ): void {
    // ASK : the first endpoint answering true gives the answer, without waiting for the others
    let askAnswered = false;

    const promises: Promise<any>[] = [];
    for (const service of this.catalog.getServices()) {
      // each source of the catalog : a SPARQL endpoint or a .rete file
      let handler = SparqlHandlerFactory.buildSingleSparqlHandler(
        this.urlFetcher,
        service.getEndpointURL(),
      );

      promises[promises.length] = new Promise((resolve, reject) => {
        handler.executeSparql(
          sparql,
          (data: any) => {
            if (data?.boolean === true && !askAnswered) {
              askAnswered = true;
              callback(data);
            }
            resolve({ endpoint: service, sparqlResult: data });
          },
          (error: any) => {
            reject(error);
          },
        );
      });
    }

    // then wait for every endpoint, failing ones included
    Promise.allSettled(promises).then((outcomes) => {
      const values: any[] = [];
      const errors: any[] = [];
      for (const o of outcomes) {
        if (o.status === "fulfilled") values.push(o.value);
        else errors.push(o.reason);
      }

      // an ASK result has a "boolean" and no "results" section
      if (values.some((v) => typeof v.sparqlResult.boolean === "boolean")) {
        if (askAnswered) return;
        // false only if every endpoint said so : a failing one could have said true
        if (errors.length == 0) callback({ head: {}, boolean: false });
        else if (errorCallback) errorCallback(errors[0]);
        return;
      }

      if (errors.length > 0) {
        if (errorCallback) errorCallback(errors[0]);
        return;
      }

      let finalResult: any = {};

      // copy the same head as first result, with an extra "endpoint" column
      finalResult.head = values[0].sparqlResult.head;
      finalResult.head.vars.push(this.extraColumnName);

      // prepare the "results" section
      finalResult.results = {
        // same distinct as first result
        distinct: values[0].sparqlResult.results.distinct,
        // never ordered
        ordered: false,
        // prepare bindings section
        bindings: [],
      };

      // then for each SPARQL results of structure {endpoint : xx, sparqlJson: {...}}
      for (const v of values) {
        // add an extra "endpoint" column with the endpoint at the end of each binding
        finalResult.results.bindings.push(
          // remap each binding to add the endpoint column at the end
          // then unpack the array
          ...v.sparqlResult.results.bindings.map(
            (b: { [x: string]: { type: string; value: any } }) => {
              if (this.addExtraEndpointColumn) {
                b[this.extraColumnName] = {
                  type: "literal",
                  value: v.endpoint.getTitle(this.lang),
                };
              }
              return b;
            },
          ),
        );
      }

      // and then call the callback
      callback(finalResult);
    });
  }
}

// Rete engine, loaded by the worker only: same version as the CLI that builds the .rete files
const RETE_SCRIPT =
  "https://cdn.jsdelivr.net/npm/rete-graph@0.7.9/dist/rete-graph.min.js";

// Rete reads a file by HTTP ranges only in a worker (sync XHR is forbidden in the page)
const RETE_WORKER = `
let graph;

onmessage = async (e) => {
  const { id, script, url, sparql } = e.data;
  try {
    if (!graph) {
      importScripts(script);
      graph = rete.open(url);
    }
    const g = await graph;
    const data = toSparqlJson(g, sparql);
    // temporary: bytes read vs file size
    console.log("[Rete]", g.stats());
    postMessage({ id, data });
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};

function toSparqlJson(g, sparql) {
  let rows;
  try {
    rows = g.queryRows(sparql);
  } catch (e) {
    // queryRows refuses ASK, query() then returns a boolean
    const res = g.query(sparql);
    if (typeof res === "boolean") return { head: {}, boolean: res };
    throw e;
  }
  try {
    const vars = rows.vars;
    const bindings = rows.all().map((row) => {
      const b = {};
      for (const v of vars) if (row[v]) b[v] = termToJson(row[v]);
      return b;
    });
    return { head: { vars }, results: { bindings } };
  } finally {
    rows.free();
  }
}

function termToJson(t) {
  if (t.kind === "iri") return { type: "uri", value: t.value };
  if (t.kind === "bnode") return { type: "bnode", value: t.value };
  const j = { type: "literal", value: t.value };
  if (t.lang) j["xml:lang"] = t.lang;
  else if (t.datatype && t.datatype !== "http://www.w3.org/2001/XMLSchema#string")
    j.datatype = t.datatype;
  return j;
}
`;

/**
 * Executes SPARQL queries in the browser, on a .rete file See (https://caviri.github.io/rete/)
 * Runs Rete in a worker, the page needs no rete-graph script
 */

export class ReteSparqlHandler implements SparqlHandlerIfc {
  // one handler per .rete file the factory is rebuilt for each query
  private static handlers = new Map<string, ReteSparqlHandler>();

  // a source ending with .rete (query string allowed) is a file not an endpoint
  static isReteSource(source: string): boolean {
    return /\.rete(\?.*)?$/i.test(source);
  }

  // the handler of this file, created on first use
  static forFile(url: string): ReteSparqlHandler {
    let handler = ReteSparqlHandler.handlers.get(url);
    if (!handler) {
      handler = new ReteSparqlHandler(url);
      ReteSparqlHandler.handlers.set(url, handler);
    }
    return handler;
  }

  private url: string;
  // created on the first query, it keeps the graph open
  private worker?: Worker;
  // queries waiting for the worker's answer, by id
  private pending = new Map<
    number,
    { ok: (d: any) => void; ko: (e: any) => void }
  >();
  private nextId = 0;

  constructor(url: string) {
    this.url = url;
  }

  executeSparql(
    sparql: string,
    callback: (data: any) => void,
    errorCallback?: (error: any) => void,
  ): void {
    this.run(sparql).then(callback, (e) => {
      console.error("[Rete error]", e);
      if (errorCallback) errorCallback(e);
    });
  }

  private run(sparql: string): Promise<any> {
    if (!this.worker) this.worker = this.createWorker();
    const id = this.nextId++;
    return new Promise<any>((ok, ko) => {
      this.pending.set(id, { ok, ko });
      this.worker!.postMessage({
        id,
        sparql,
        script: RETE_SCRIPT,
        // the worker cannot resolve a relative URL
        url: new URL(this.url, document.baseURI).href,
      });
    });
  }

  // same as the console test: a worker built from a string
  private createWorker(): Worker {
    const blob = new Blob([RETE_WORKER], { type: "text/javascript" });
    const worker = new Worker(URL.createObjectURL(blob));
    worker.onmessage = (e) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.error) p.ko(new Error(e.data.error));
      else p.ok(e.data.data);
    };
    return worker;
  }
}

/**
 * Other way from the Rete doc: fetch the whole .rete file, then open its bytes in the page.
 * Not used by the factory. Needs the rete-graph script in the page, which exposes the global rete
 */
export class ReteFetchSparqlHandler implements SparqlHandlerIfc {
  // one handler per .rete file the factory is rebuilt for each query
  private static handlers = new Map<string, ReteFetchSparqlHandler>();

  // the handler of this file, created on first use
  static forFile(url: string): ReteFetchSparqlHandler {
    let handler = ReteFetchSparqlHandler.handlers.get(url);
    if (!handler) {
      handler = new ReteFetchSparqlHandler(url);
      ReteFetchSparqlHandler.handlers.set(url, handler);
    }
    return handler;
  }

  private url: string;
  //loaded rete graph, or undefined if not yet loaded
  private graph?: Promise<any>;

  constructor(url: string) {
    this.url = url;
  }

  executeSparql(
    sparql: string,
    callback: (data: any) => void,
    errorCallback?: (error: any) => void,
  ): void {
    this.getGraph()
      .then((g) => this.toSparqlJson(g, sparql))
      .then(callback, (e) => {
        console.error("[Rete error]", e);
        if (errorCallback) errorCallback(e);
      });
  }

  private getGraph(): Promise<any> {
    if (!this.graph) {
      const rete = (window as any).rete;
      // not Kept: the script may still be loading, the next query tries again
      if (!rete) {
        return Promise.reject(
          new Error(
            "rete-graph is not loaded : add its <script> to the page to query " +
              this.url,
          ),
        );
      }

      this.graph = fetch(this.url)
        .then((r) => {
          if (!r.ok) throw new Error(r.status + " on " + this.url);
          return r.arrayBuffer();
        })
        .then((buf) => rete.open(new Uint8Array(buf)));
    }
    return this.graph;
  }

  // Rete returns Term objetcs, Sparnatural and YASR expect the SPARQL JSON results format
  private toSparqlJson(graph: any, sparql: string): any {
    let rows: any;
    try {
      rows = graph.queryRows(sparql);
    } catch (e) {
      // queryRows refuses ASK, query() then returns a boolean
      const res = graph.query(sparql);
      if (typeof res === "boolean") return { head: {}, boolean: res };
      throw e;
    }
    try {
      const vars: string[] = rows.vars;
      const bindings = rows.all().map((row: any) => {
        const b: any = {};
        // unbound variable (OPTIONAL with no match): key left out, as in SPARQL JSON
        for (const v of vars) if (row[v]) b[v] = this.termToJson(row[v]);
        return b;
      });
      return { head: { vars }, results: { bindings } };
    } finally {
      // rows live in the WASM memory, free them or the heap keeps growing
      rows.free();
    }
  }

  private termToJson(t: any): any {
    if (t.kind === "iri") return { type: "uri", value: t.value };
    if (t.kind === "bnode") return { type: "bnode", value: t.value };
    const j: any = { type: "literal", value: t.value };
    if (t.lang) j["xml:lang"] = t.lang;
    else if (
      t.datatype &&
      t.datatype !== "http://www.w3.org/2001/XMLSchema#string"
    )
      j.datatype = t.datatype;
    return j;
  }
}
