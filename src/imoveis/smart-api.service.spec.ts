import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { AxiosError } from 'axios';
import { defer, of, throwError } from 'rxjs';
import { SmartApiService } from './smart-api.service';

describe('Consulta de imóveis no CRM', () => {
  let consultar: jest.Mock;
  let service: SmartApiService;

  beforeEach(() => {
    jest.useFakeTimers();
    consultar = jest.fn();
    const http = { get: () => defer(() => consultar()) };
    service = new SmartApiService(http as unknown as HttpService, new ConfigService());
  });

  afterEach(() => jest.useRealTimers());

  it('repete uma resposta interrompida e retorna os dados da tentativa seguinte', async () => {
    const imoveis = [{ id: 7 }];
    consultar
      .mockReturnValueOnce(throwError(() => new AxiosError('stream has been aborted', 'ERR_BAD_RESPONSE')))
      .mockReturnValueOnce(of({ data: { imoveis } }));

    const resultado = service.fetchImoveis('teste', 999);
    await jest.advanceTimersByTimeAsync(1000);

    await expect(resultado).resolves.toEqual(imoveis);
    expect(consultar).toHaveBeenCalledTimes(2);
  });

  it('propaga erros permanentes sem repetir a chamada', async () => {
    const error = new AxiosError('Unauthorized', 'ERR_BAD_REQUEST');
    consultar.mockReturnValue(throwError(() => error));

    await expect(service.fetchImoveis('teste', 999)).rejects.toBe(error);
    expect(consultar).toHaveBeenCalledTimes(1);
  });
});
