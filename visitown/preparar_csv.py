#!/usr/bin/env python3
"""Export de visitas da Visitown (.xlsx) -> visitas.csv para a tabela public.visitas do Supabase.

Uso:  python3 visitown/preparar_csv.py ~/Downloads/visits_123.xlsx [saida.csv]

Só biblioteca padrão. Não leva nome, telefone, e-mail nem comentários dos visitantes, e tira as visitas de teste.
"""
import csv
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime
from pathlib import Path

NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'

# coluna do CSV -> cabeçalho(s) no export (as perguntas mudaram de nome entre formulários: vale a que tiver resposta)
CAMPOS = {
    'id': ['Id'],
    'agendada_para': ['Agendada Para'],
    'solicitada_em': ['Solicitada Em'],
    'status': ['Status'],
    'natureza': ['Natureza'],
    'motivo': ['Motivo Cancelamento'],
    'consultor': ['Consultor Responsável'],
    'demonstrador': ['Demonstrador'],
    'imovel': ['Imóvel'],
    'custo': ['Total (R$)'],
    'duracao_min': ['Duração (min)'],
    'intencao': ['Intenção de locação', 'Intenção de locação:'],
    'portaria': ['A portaria te liberou?'],
    'senha': ['A senha informada funcionou para acessar a unidade?'],
    'condicao': ['Condições gerais do imóvel', 'Condições gerais do imóvel:'],
    'faxina': ['A unidade precisa de faxina?'],
    'manutencao': ['A unidade precisa de manutenção?'],
}
SAIDA = list(CAMPOS)
SAIDA.insert(SAIDA.index('imovel') + 1, 'predio')


def ler_planilha(caminho):
    with zipfile.ZipFile(caminho) as z:
        textos = []
        if 'xl/sharedStrings.xml' in z.namelist():
            raiz = ET.fromstring(z.read('xl/sharedStrings.xml'))
            textos = [''.join(t.text or '' for t in si.iter(NS + 't')) for si in raiz]
        aba = ET.fromstring(z.read('xl/worksheets/sheet1.xml'))
    for linha in aba.iter(NS + 'row'):
        celulas = {}
        for c in linha.iter(NS + 'c'):
            col = 0
            for ch in re.match('[A-Z]+', c.get('r')).group():
                col = col * 26 + ord(ch) - 64
            v = c.find(NS + 'v')
            if c.get('t') == 'inlineStr':
                valor = ''.join(t.text or '' for t in c.iter(NS + 't'))
            elif v is None:
                valor = ''
            else:
                valor = textos[int(v.text)] if c.get('t') == 's' else v.text
            celulas[col - 1] = (valor or '').strip()
        yield celulas


def data_iso(v):
    return datetime.strptime(v, '%d/%m/%Y %H:%M').isoformat() if v else ''


def nome(v):
    v = ' '.join(v.split()).title()
    return re.sub(r'\b(De|Da|Do|Dos|Das|E)\b', lambda m: m.group().lower(), v)


def sem_acento(v):
    return unicodedata.normalize('NFD', v).encode('ascii', 'ignore').decode().lower()


def predio(imovel):
    """landing-campo-belo-204 -> Landing Campo Belo (corta no número da unidade)."""
    if imovel.startswith('http'):
        return ''
    partes = [p for p in re.split(r'[^a-z0-9]+', sem_acento(imovel)) if p]
    fim = next((i for i, p in enumerate(partes) if i and re.match(r'\d|[a-h]\d{1,2}$', p)), len(partes))
    partes = partes[:fim]
    while len(partes) > 1 and partes[-1] in ('nr', 'r', 'ap', 'torre'):
        partes.pop()
    return ' '.join(partes).title()


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    linhas = ler_planilha(Path(sys.argv[1]).expanduser())
    cab = {}
    for i, h in next(linhas).items():
        cab.setdefault(h, i)
    faltam = [hs[0] for hs in CAMPOS.values() if not any(h in cab for h in hs)]
    if faltam:
        sys.exit('O export mudou. Colunas que não achei: ' + ', '.join(faltam))

    saida = Path(sys.argv[2] if len(sys.argv) > 2 else 'visitas.csv').expanduser()
    n = testes = 0
    with open(saida, 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, SAIDA)
        w.writeheader()
        for l in linhas:
            r = {k: next((l[cab[h]] for h in hs if h in cab and l.get(cab[h])), '') for k, hs in CAMPOS.items()}
            if not r['id']:
                continue
            if r['motivo'] == 'Visita de teste' or 'teste' in sem_acento(r['imovel']):
                testes += 1
                continue
            r['agendada_para'] = data_iso(r['agendada_para'])
            r['solicitada_em'] = data_iso(r['solicitada_em'])
            r['consultor'] = nome(r['consultor'])
            r['demonstrador'] = nome(r['demonstrador'])
            r['predio'] = predio(r['imovel'])
            w.writerow(r)
            n += 1
    print(f'{saida}: {n} visitas ({testes} de teste ficaram fora)')


if __name__ == '__main__':
    main()
