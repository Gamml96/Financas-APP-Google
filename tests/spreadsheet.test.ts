import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { parseSpreadsheet } from '../src/services/spreadsheet';

describe('parseSpreadsheet', () => {
  it('lê a primeira aba como objetos, com datas como Date e vazios como ""', async () => {
    const worksheet = XLSX.utils.json_to_sheet([
      {
        data: new Date(2026, 11, 25),
        valor: 150.5,
        tipo: 'Despesa',
        categoria: 'Alimentação',
        descricao: 'Exemplo sintético',
        conta: 'Carteira',
      },
      {
        data: new Date(2026, 11, 26),
        valor: 3500,
        tipo: 'Receita',
        categoria: 'Salário',
        descricao: '',
        conta: 'Conta Corrente',
      },
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Template');
    const buffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

    const rows = await parseSpreadsheet(buffer);

    expect(rows).toHaveLength(2);
    expect(rows[0].valor).toBe(150.5);
    expect(rows[0].tipo).toBe('Despesa');
    expect(rows[0].data).toBeInstanceOf(Date);
    expect((rows[0].data as Date).getFullYear()).toBe(2026);
    expect(rows[1].descricao).toBe('');
  });
});
