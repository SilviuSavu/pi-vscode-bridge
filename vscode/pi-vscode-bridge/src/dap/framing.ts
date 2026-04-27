import type { AnyDapProtocolMessage } from "./types";

const HEADER_DELIMITER = Buffer.from("\r\n\r\n", "utf8");
const CONTENT_LENGTH_HEADER = /^content-length\s*:\s*(\d+)$/i;

export class DapMessageReader {
    private buffer: Buffer = Buffer.alloc(0) as Buffer;

    append(chunk: Buffer | string): AnyDapProtocolMessage[] {
        const nextChunk: Buffer = (typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk) as Buffer;
        this.buffer = (this.buffer.length === 0 ? nextChunk : Buffer.concat([this.buffer, nextChunk])) as Buffer;

        const messages: AnyDapProtocolMessage[] = [];
        while (true) {
            const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
            if (headerEnd === -1) break;

            const headerBlock = this.buffer.slice(0, headerEnd).toString("utf8");
            const contentLength = parseContentLength(headerBlock);
            const frameStart = headerEnd + HEADER_DELIMITER.length;
            const frameEnd = frameStart + contentLength;
            if (this.buffer.length < frameEnd) break;

            const body = this.buffer.slice(frameStart, frameEnd).toString("utf8");
            this.buffer = this.buffer.slice(frameEnd);
            messages.push(JSON.parse(body) as AnyDapProtocolMessage);
        }

        return messages;
    }

    reset(): void {
        this.buffer = Buffer.alloc(0) as Buffer;
    }
}

export function encodeDapMessage(message: AnyDapProtocolMessage): Buffer {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
    return Buffer.concat([header, body]);
}

function parseContentLength(headerBlock: string): number {
    for (const line of headerBlock.split(/\r?\n/)) {
        const match = line.match(CONTENT_LENGTH_HEADER);
        if (!match) continue;
        return Number(match[1]);
    }
    throw new Error("DAP frame is missing a Content-Length header");
}
