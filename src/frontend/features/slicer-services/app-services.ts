import { useEffect } from "react";
import { LibraryId } from "@backend/features/library/library-id";
import { type InsertableOut } from "@backend/features/library/contract";
import {
    type ConfigurationResult,
    type PartialSelection
} from "@backend/features/configurations/contract";
import { UseSource } from "@backend/features/analytics/usage";
import { apiGet } from "../../lib/api-client";
import { toInsertablePath, toLibraryPath } from "../../lib/api-paths";
import { queryClient } from "../../lib/query-client";
import { type SlicerBridge, useSlicerBridge } from "../../lib/slicer-bridge";
import { getLibraryQuery, getLibraryVersionQuery } from "../library/queries";
import { getSearchDbQuery } from "../search/queries";
import { doSearch } from "../search/search";
import { sendToSlicer } from "../download/queries";

/**
 * Services other apps in Unlayered Slicer can call through its app relay
 * (slicer.callApp): find a part, and put a configured one on the plate. The
 * slicer only passes calls along; the work runs here, as the signed-in user.
 */
const SERVICES = ["parts.search", "parts.insert"] as const;

const LIBRARIES = Object.values(LibraryId);
const DEFAULT_LIMIT = 8;
/** Parameters are fetched for this many results; the rest come back without. */
const MAX_DETAILED = 5;

interface AppCall {
    callId: string;
    method: string;
    params?: Record<string, unknown>;
}

class ServiceError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message);
    }
}

async function loadLibrary(libraryId: LibraryId) {
    const version = await queryClient.fetchQuery(
        getLibraryVersionQuery(libraryId)
    );
    const [library, searchDb] = await Promise.all([
        queryClient.fetchQuery(getLibraryQuery(libraryId, version)),
        queryClient.fetchQuery(getSearchDbQuery(libraryId, version))
    ]);
    return { library, searchDb };
}

function getConfiguration(
    insertable: InsertableOut
): Promise<ConfigurationResult> {
    return apiGet("/configuration" + toInsertablePath(insertable.id), {
        cacheId: insertable.microversionId
    });
}

async function searchParts(params: Record<string, unknown>) {
    const query = typeof params.query === "string" ? params.query : "";
    if (!query.trim()) {
        throw new ServiceError("bad-params", "query is required");
    }
    const limit =
        typeof params.limit === "number"
            ? Math.min(Math.max(1, params.limit), 25)
            : DEFAULT_LIMIT;
    const hits: {
        id: string;
        name: string;
        library: LibraryId;
        group: string;
        configurable: boolean;
        partNumber?: string;
        values?: PartialSelection;
        insertable: InsertableOut;
    }[] = [];
    for (const libraryId of LIBRARIES) {
        const { library, searchDb } = await loadLibrary(libraryId);
        if (!searchDb) continue;
        for (const hit of doSearch({ searchDb, query }).hits) {
            const insertable = library.insertables[hit.id];
            if (!insertable || !insertable.isVisible) continue;
            hits.push({
                id: hit.id,
                name: insertable.name,
                library: libraryId,
                group: library.groups[insertable.groupId]?.name ?? "",
                configurable: insertable.isConfigurable,
                partNumber: hit.partNumber,
                values: hit.values,
                insertable
            });
        }
    }
    // Each library ranks its own hits; interleave so one library cannot crowd out the rest.
    const byLibrary = LIBRARIES.map((id) =>
        hits.filter((h) => h.library === id)
    );
    const ranked: typeof hits = [];
    for (
        let i = 0;
        ranked.length < limit && byLibrary.some((l) => i < l.length);
        ++i
    )
        for (const list of byLibrary)
            if (i < list.length && ranked.length < limit) ranked.push(list[i]);

    return {
        parts: await Promise.all(
            ranked.map(async ({ insertable, ...hit }, index) => {
                if (!hit.configurable || index >= MAX_DETAILED) return hit;
                const configuration = await getConfiguration(insertable);
                return { ...hit, parameters: configuration.parameters };
            })
        )
    };
}

async function findInsertable(id: string): Promise<InsertableOut> {
    for (const libraryId of LIBRARIES) {
        const { library } = await loadLibrary(libraryId);
        if (library.insertables[id]) return library.insertables[id];
    }
    throw new ServiceError("not-found", `no part with id ${id}`);
}

async function insertPart(
    bridge: SlicerBridge,
    params: Record<string, unknown>
) {
    const id = typeof params.id === "string" ? params.id : "";
    if (!id) {
        throw new ServiceError(
            "bad-params",
            "id is required (from parts.search)"
        );
    }
    const access = await apiGet<{ signedIn: boolean }>(
        "/access-data" + toLibraryPath(LibraryId.FRC_DESIGN_LIB)
    );
    if (!access.signedIn) {
        throw new ServiceError(
            "sign-in",
            "Sign in to FRCDesign first: open it in the slicer's sidebar and sign in with Onshape."
        );
    }
    const insertable = await findInsertable(id);
    const selection =
        params.selection && typeof params.selection === "object"
            ? (params.selection as PartialSelection)
            : undefined;
    const fileName = await sendToSlicer(bridge, insertable, selection, {
        isFavorite: false,
        source: UseSource.SEARCH
    });
    return { name: insertable.name, fileName };
}

/** Offers this app's services while it runs inside Unlayered Slicer. Mount once. */
export function useSlicerAppServices(): void {
    const bridge = useSlicerBridge();
    useEffect(() => {
        if (!bridge) return;
        const onCall = (data: unknown) => {
            const call = data as AppCall;
            const params = call.params ?? {};
            const work =
                call.method === "parts.search"
                    ? searchParts(params)
                    : call.method === "parts.insert"
                      ? insertPart(bridge, params)
                      : Promise.reject(
                            new ServiceError(
                                "no-service",
                                `unknown service ${call.method}`
                            )
                        );
            work.then(
                (result) =>
                    bridge.send("slicer.appReply", {
                        callId: call.callId,
                        result
                    }),
                (error: unknown) =>
                    bridge.send("slicer.appReply", {
                        callId: call.callId,
                        error: {
                            code:
                                error instanceof ServiceError
                                    ? error.code
                                    : "failed",
                            message:
                                error instanceof Error
                                    ? error.message
                                    : String(error)
                        }
                    })
            );
        };
        bridge.on("slicer.appCall", onCall);
        void bridge.send("slicer.provideServices", { services: [...SERVICES] });
        return () => bridge.off("slicer.appCall", onCall);
    }, [bridge]);
}
