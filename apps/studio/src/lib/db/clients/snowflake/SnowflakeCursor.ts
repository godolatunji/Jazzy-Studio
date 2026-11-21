import type { Connection, RowStatement, DataType } from 'snowflake-sdk';
import type { Readable } from 'stream';
import { BeeCursor, TableColumn } from '../../models';
import { waitFor } from '../base/wait';
import { normalizeArrayRow, numberColumnIndexes, startStatement } from './utils';

/**
 * Streams the rows of a single statement in chunks. The statement is executed
 * exactly once, with `streamResult` so rows are pulled from the result set as
 * the consumer reads them.
 */
export class SnowflakeCursor extends BeeCursor {
  private statement: RowStatement | undefined;
  private stream: Readable | undefined;
  private rowBuffer: any[][] = [];
  private numberIndexes: number[] = [];
  private bufferReady = false;
  private end = false;
  private error: Error | undefined;
  private closed = false;

  constructor(
    private getConnection: () => Promise<Connection>,
    private query: string,
    chunkSize: number,
    private fetchAsString: DataType[] = ['Number', 'Date']
  ) {
    super(chunkSize);
  }

  get columns(): TableColumn[] | null {
    const columns = this.statement?.getColumns();
    if (!columns) return null;
    return columns.map((c) => ({
      columnName: c.getName(),
      dataType: c.getType(),
    }));
  }

  async start(): Promise<void> {
    const connection = await this.getConnection();
    const execution = startStatement(connection, {
      sqlText: this.query,
      streamResult: true,
      rowMode: 'array',
      fetchAsString: this.fetchAsString,
    });
    this.statement = execution.statement;
    const { statement } = await execution.done;
    this.statement = statement;
    this.numberIndexes = numberColumnIndexes(statement.getColumns());

    if (this.closed) return;

    this.stream = statement.streamRows();
    this.stream.on('data', this.handleRow.bind(this));
    this.stream.on('end', this.handleEnd.bind(this));
    this.stream.on('error', this.handleError.bind(this));
  }

  private handleRow(row: any[]) {
    this.rowBuffer.push(normalizeArrayRow(row, this.numberIndexes));
    if (this.rowBuffer.length >= this.chunkSize) {
      this.stream?.pause();
      this.bufferReady = true;
    }
  }

  private handleEnd() {
    this.end = true;
    this.bufferReady = true;
  }

  private handleError(error: Error) {
    this.error = error;
    this.end = true;
    this.bufferReady = true;
  }

  private pop() {
    const result = this.rowBuffer;
    this.rowBuffer = [];
    return result;
  }

  async read(): Promise<any[][]> {
    if (this.error) throw this.error;
    if (this.end || this.closed || !this.stream) return this.pop();
    await waitFor(() => this.bufferReady);
    if (this.error) throw this.error;
    const results = this.pop();
    if (!this.end) {
      this.bufferReady = false;
      this.stream?.resume();
    }
    return results;
  }

  async cancel(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const finished = this.end;
    this.end = true;
    this.bufferReady = true;
    this.stream?.destroy();
    if (!finished && this.statement) {
      await new Promise<void>((resolve) => {
        try {
          this.statement.cancel(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }
}
