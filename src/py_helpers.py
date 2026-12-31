def read_logger_file(path, sep=',', decimal='.', header_line=0, unit_rows=0, time_columns=None,
                     time_format=None, dayfirst=False, gap_values=(), encoding='utf-8',
                     timestamps='start', file_pattern='*'):
    """Read a logger or lidar text export into a DataFrame indexed by timestamp.

    Written by Wind Workflow Builder. header_line is the line (from 0) holding the column names and
    unit_rows the number of lines under it to skip (units, statistics). A folder reads every file
    matching file_pattern, in name order, with the same settings. timestamps='end' moves end-of-interval
    timestamps to the start of each interval, which is what brightwind expects.
    """
    if os.path.isdir(path):
        files = sorted(f for f in glob.glob(os.path.join(path, file_pattern)) if os.path.isfile(f))
        if not files:
            raise FileNotFoundError(f'No files matching {file_pattern} in {path}')
        data = pd.concat([read_logger_file(f, sep, decimal, header_line, unit_rows, time_columns, time_format,
                                           dayfirst, gap_values, encoding) for f in files])
    else:
        skip = list(range(header_line)) + list(range(header_line + 1, header_line + 1 + unit_rows))
        opts = dict(sep=sep, decimal=decimal, skiprows=skip, na_values=list(gap_values), encoding=encoding,
                    skipinitialspace=True)
        if len(sep) > 1 and sep != r'\s+':
            opts['engine'] = 'python'
        else:
            opts['low_memory'] = False
        data = pd.read_csv(path, **opts)
        data.columns = [str(c).strip() for c in data.columns]
        data = data.loc[:, [not c.startswith('Unnamed:') for c in data.columns]]
        cols = list(time_columns) if time_columns else [data.columns[0]]
        stamp = data[cols[0]].astype(str).str.strip()
        for c in cols[1:]:
            stamp = stamp + ' ' + data[c].astype(str).str.strip()
        if time_format:
            index = pd.to_datetime(stamp, format=time_format)
        else:
            index = pd.to_datetime(stamp, dayfirst=dayfirst)
        data = data.drop(columns=cols)
        data.index = pd.DatetimeIndex(index, name='Timestamp')
        if data.index.tz is not None:
            data.index = data.index.tz_localize(None)
        for c in data.columns:
            if not pd.api.types.is_numeric_dtype(data[c]):
                text = data[c].astype(str).str.strip()
                if decimal != '.':
                    text = text.str.replace(decimal, '.', regex=False)
                num = pd.to_numeric(text, errors='coerce')
                if num.notna().sum() >= 0.9 * data[c].notna().sum():
                    data[c] = num
    if timestamps == 'end' and len(data) > 1:
        steps = data.index.to_series().diff().dropna()
        steps = steps[steps > pd.Timedelta(0)].mode()
        if len(steps):
            data.index = data.index - steps.iloc[0]
    return data


def check_time_series(data, time_step=None, fix='drop_duplicates', flat_hours=6.0):
    """Check a timestamped DataFrame before analysis. Returns (data, report).

    Written by Wind Workflow Builder. It finds the time step, repeated and off-grid timestamps, gaps, data
    recovery, values outside physical ranges, flat-lined sensors and gap codes left in the data.
    fix='none' only reports. 'drop_duplicates' sorts the rows and keeps the first of each repeated
    timestamp. 'regular_grid' also drops rows off the time step grid and adds empty rows for missing
    intervals, so data recovery is counted on a complete time axis.
    """
    if not isinstance(data.index, pd.DatetimeIndex):
        raise TypeError('check_time_series needs a DataFrame indexed by timestamp, as the load and import tools return.')
    rows = []

    def add(check, status, result, detail=''):
        rows.append({'check': check, 'status': status, 'result': result, 'detail': detail})

    def n_of(k, word):
        return f'{k} {word}' + ('' if k == 1 else 's')

    def span(td):
        mins = td / pd.Timedelta(minutes=1)
        if mins < 120:
            return f'{mins:g} min'
        if mins < 2880:
            return f'{mins / 60:.1f} h'
        return f'{mins / 1440:.1f} days'

    back = int((data.index.to_series().diff() < pd.Timedelta(0)).sum())
    add('Row order', 'OK' if not back else 'Check', 'in time order' if not back else n_of(back, 'jump') + ' back in time',
        '' if not back else 'Rows are put in time order unless fix is none.')
    srt = data.sort_index(kind='stable')
    rep = srt.index.duplicated(keep='first')
    n_rep = int(rep.sum())
    exact = int(srt.assign(__t=srt.index).duplicated().sum())
    if not n_rep:
        add('Repeated timestamps', 'OK', 'none')
    else:
        add('Repeated timestamps', 'Problem' if n_rep > exact else 'Check', n_of(n_rep, 'row'),
            f'{exact} exact copies of an earlier row, {n_rep - exact} with different values. The first of each is kept unless fix is none.')
    uniq = srt[~rep]
    diffs = uniq.index.to_series().diff().dropna()
    if time_step is not None and str(time_step).strip():
        step = pd.Timedelta(minutes=float(time_step)) if str(time_step).replace('.', '', 1).isdigit() else pd.Timedelta(str(time_step))
    else:
        pos = diffs[diffs > pd.Timedelta(0)]
        step = pos.mode().iloc[0] if len(pos) else None
    if step is None or step <= pd.Timedelta(0):
        add('Time step', 'Problem', 'could not be found', 'The data needs at least two different timestamps.')
        report = pd.DataFrame(rows)
        print(report.to_string(index=False))
        return data, report
    share = float((diffs == step).mean()) if len(diffs) else 1.0
    add('Time step', 'OK' if share >= 0.95 else 'Check', span(step), f'{share:.1%} of intervals are exactly this long.')
    off = (uniq.index - uniq.index.normalize()) % step != pd.Timedelta(0)
    n_off = int(off.sum())
    add('Off-grid timestamps', 'OK' if not n_off else 'Check', n_of(n_off, 'row'),
        '' if not n_off else f'Not on the {span(step)} grid counted from midnight. regular_grid drops them.')
    on = uniq.index[~off]
    if not len(on):
        report = pd.DataFrame(rows)
        print(report.to_string(index=False))
        return data, report
    start, end = on.min(), on.max()
    expected = int((end - start) / step) + 1
    recovery = len(on) / expected
    gaps = diffs[diffs > step]
    add('Period', 'OK', f'{start} to {end}', f'{(end - start) / pd.Timedelta(days=1):.1f} days, {expected} intervals of {span(step)}.')
    add('Data recovery', 'OK' if recovery >= 0.9 else 'Check', f'{recovery:.1%}',
        n_of(expected - len(on), 'missing interval') + ' in ' + n_of(len(gaps), 'gap') + (f'; the longest is {span(gaps.max() - step)}.' if len(gaps) else '.'))

    num = uniq.select_dtypes('number')
    low = [(c, num[c].notna().sum() / expected) for c in num.columns]
    low = [(c, f) for c, f in low if f < 0.9]
    add('Column coverage', 'OK' if not low else 'Check', f'{len(num.columns) - len(low)} of {len(num.columns)} columns above 90%',
        '; '.join(f'{c} {f:.0%}' for c, f in sorted(low, key=lambda x: x[1])[:8]))

    ranges = [(r'(spd|speed|wspd|^ws|_ws)(?!.*(std|sd|dev|ti\b))', 0, 75, 'speed'),
              (r'(^dir|_dir|dir_|direction|^wd|_wd)', 0, 360, 'direction'),
              (r'(^tmp|_tmp|temp|^t\d|_t$)', -60, 60, 'temperature'),
              (r'(^rh|_rh|humid)', 0, 105, 'humidity')]
    bad = []
    for c in num.columns:
        name = c.lower()
        for pat, lo, hi, kind in ranges:
            if re.search(pat, name):
                n_bad = int(((num[c] < lo) | (num[c] > hi)).sum())
                if n_bad:
                    bad.append(f'{c} {n_bad} outside {lo} to {hi}')
                break
    add('Physical ranges', 'OK' if not bad else 'Check', 'all in range' if not bad else n_of(len(bad), 'column'), '; '.join(bad[:8]),)

    codes = [-9999.99, -9999.0, -999.99, -999.9, -999.0, -99.99, 9999.0, 9999.99, 99999.0]
    left = [(c, int(num[c].isin(codes).sum())) for c in num.columns]
    left = [(c, k) for c, k in left if k]
    add('Gap codes left in', 'OK' if not left else 'Problem', 'none found' if not left else n_of(len(left), 'column'),
        '' if not left else '; '.join(f'{c} {k}' for c, k in left[:8]) + '. Add the code to gap values when importing.')

    run_len = max(2, int(round(float(flat_hours) * 3600 / step.total_seconds())))
    flat = []
    for c in num.columns:
        s = num[c]
        if s.nunique() <= 10:
            continue
        grp = (s != s.shift()).cumsum()
        size = s.groupby(grp).transform('size')
        stuck = s.notna() & (size >= run_len)
        if stuck.any():
            flat.append(f'{c} {span(int(stuck.sum()) * step)}')
    add('Flat-lined sensors', 'OK' if not flat else 'Check', 'none' if not flat else n_of(len(flat), 'column'),
        '' if not flat else f'Same value for {flat_hours:g} h or more: ' + '; '.join(flat[:8]))

    if fix == 'none':
        out = data
    elif fix == 'regular_grid':
        out = uniq[~off].reindex(pd.date_range(start, end, freq=step, name=data.index.name))
    else:
        out = uniq
    report = pd.DataFrame(rows)
    print(report[['status', 'check', 'result']].to_string(index=False))
    return out, report
