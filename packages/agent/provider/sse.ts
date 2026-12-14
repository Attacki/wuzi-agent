export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Incrementally parses an HTTP `text/event-stream` `ReadableStream<Uint8Array>`,
 * safely handling arbitrary chunk splits across UTF-8 characters and CRLF/LF boundaries.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncIterable<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseEvent | null => {
    if (dataLines.length === 0 && eventName === undefined && eventId === undefined) {
      return null;
    }
    const event: SseEvent = {
      ...(eventName !== undefined ? { event: eventName } : {}),
      ...(eventId !== undefined ? { id: eventId } : {}),
      data: dataLines.join('\n'),
    };
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return event;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, '');
        buffer = buffer.slice(newlineIdx + 1);

        if (rawLine === '') {
          const evt = flush();
          if (evt) {
            yield evt;
          }
          continue;
        }

        if (rawLine.startsWith(':')) {
          continue;
        }

        const colonIdx = rawLine.indexOf(':');
        const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
        let fieldVal = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
        if (fieldVal.startsWith(' ')) {
          fieldVal = fieldVal.slice(1);
        }

        if (field === 'event') {
          eventName = fieldVal;
        } else if (field === 'data') {
          dataLines.push(fieldVal);
        } else if (field === 'id') {
          eventId = fieldVal;
        }
      }
    }

    const trailing = (buffer + decoder.decode()).replace(/\r$/, '');
    if (trailing.startsWith('data:')) {
      dataLines.push(trailing.slice(5).trimStart());
    }
    const finalEvt = flush();
    if (finalEvt) {
      yield finalEvt;
    }
  } finally {
    reader.releaseLock();
  }
}
