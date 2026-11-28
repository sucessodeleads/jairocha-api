import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { catchError, firstValueFrom, of, retry, timer } from 'rxjs';
import { isAxiosError } from 'axios';
import { plainToInstance } from 'class-transformer';
import { ImovelSmartResponseDto } from './dto/imovel-smart-response.dto';
import { ImovelSmartRequestDto } from './dto/imovel-smart-request.dto';
import { TipoImovelId } from './enums/imovel.enum';

function respostaInterrompida(error: unknown): boolean {
  return isAxiosError(error) && error.code === 'ERR_BAD_RESPONSE'
    && error.message === 'stream has been aborted';
}

@Injectable()
export class SmartApiService {
  private readonly logger = new Logger(SmartApiService.name);
  private readonly apiUrlSmart    = 'https://app.smart.youdigital.com.br/sites/v1/imovel/listarImoveisFiltro';
  private readonly apiUrlSmartOne = 'https://app.smart.youdigital.com.br/sites/v1/imovel/listarImoveisLista';

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  async fetchImoveis(
    token: string,
    quantidadeImoveis: number,
    statusImovelStr?: 'V' | 'L',
    novos?: boolean,
    usados?: boolean,
    tipoImovel?: TipoImovelId,
    destaqueNoBanner?: boolean,
    destaqueNoSite?: boolean,
  ): Promise<ImovelSmartResponseDto[]> {
    const params: ImovelSmartRequestDto = {
      token,
      quantidadeImoveis,
      ...(statusImovelStr && { statusImovelStr }),
      ...(tipoImovel && { tipoImovel }),
      ...(novos !== undefined && { novos }),
      ...(usados !== undefined && { usados }),
      ...(destaqueNoBanner !== undefined && { destaqueNoBanner }),
      ...(destaqueNoSite !== undefined && { destaqueNoSite }),
    };

    this.logger.log(`Filtros para busca na Smart API: ${JSON.stringify({ ...params, token: '[redacted]' })}`);
    
    try {
      return await this.consultarImoveis(params);
    } catch (error) {
      if (quantidadeImoveis <= 1 || !respostaInterrompida(error)) throw error;
      this.logger.warn('CRM interrompeu o envio. Consultando imóveis por página.');
      return this.consultarImoveisPaginados(params, quantidadeImoveis);
    }
  }

  private async consultarImoveis(params: ImovelSmartRequestDto & {
    paginado?: boolean;
    startpag?: number;
    pagAtual?: number;
    qtdTotal?: number;
  }): Promise<ImovelSmartResponseDto[]> {
    const response = await firstValueFrom(
      this.httpService.get<{ imoveis: any[] }>(this.apiUrlSmart, {
        params: {
          filtro: JSON.stringify(params),
        },
      }).pipe(
        retry({
          count: 2,
          delay: (error: unknown, tentativa) => {
            if (!isAxiosError(error)) throw error;
            const status = error.response?.status;
            const falhaTemporaria = status === 502 || status === 503 || status === 504
              || ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(error.code ?? '')
              || respostaInterrompida(error);
            if (!falhaTemporaria) throw error;

            this.logger.warn(`Consulta ao CRM interrompida. Nova tentativa (${tentativa}/2).`);
            return timer(tentativa * 1000);
          },
        }),
        catchError(error => {
          if (error.response?.status === 404) {
            this.logger.log('Nenhum imóvel encontrado na Smart API (404)');
            return of({ data: { imoveis: [] } });
          }
          throw error;
        })
      )
    );
    
    if (!Array.isArray(response.data?.imoveis)) throw new Error('Resposta inválida do CRM.');
    return response.data.imoveis;
  }

  private async consultarImoveisPaginados(
    params: ImovelSmartRequestDto,
    limite: number,
  ): Promise<ImovelSmartResponseDto[]> {
    const { data } = await firstValueFrom(this.httpService.get<{ total: number }>(
      this.apiUrlSmart.replace('listarImoveisFiltro', 'totalImoveisFiltro'),
      { params: { filtro: JSON.stringify(params) } },
    ));
    if (!Number.isSafeInteger(data.total) || data.total < 0) {
      throw new Error('CRM retornou um total inválido de imóveis.');
    }

    const quantidade = Math.min(data.total, limite);
    const imoveis: ImovelSmartResponseDto[] = [];
    const ids = new Set<number>();
    let tamanhoPagina = Math.min(8, quantidade);
    let pagina = 1;

    while (imoveis.length < quantidade) {
      const tamanho = Math.min(tamanhoPagina, quantidade - imoveis.length);
      let lote: ImovelSmartResponseDto[];
      try {
        lote = await this.consultarImoveis({
          ...params,
          quantidadeImoveis: tamanho,
          paginado: true,
          startpag: imoveis.length,
          pagAtual: pagina,
          qtdTotal: data.total,
        });
      } catch (error) {
        if (tamanho === 1 || !respostaInterrompida(error)) throw error;
        tamanhoPagina = Math.floor(tamanho / 2);
        continue;
      }

      if (lote.length !== tamanho || lote.some(imovel => ids.has(imovel.id))) {
        throw new Error('CRM retornou páginas incompletas ou repetidas.');
      }
      for (const imovel of lote) ids.add(imovel.id);
      imoveis.push(...lote);
      pagina++;
    }

    if (ids.size !== quantidade) throw new Error('CRM retornou imóveis duplicados na paginação.');
    return imoveis;
  }

  private async fetchImoveisOne(token: string, codigos: string): Promise<any[]> {
    const params: ImovelSmartRequestDto = {
      token,
      codigos,
    };

    this.logger.log(`Filtros para busca na Smart API: ${JSON.stringify({ ...params, token: '[redacted]' })}`);
    
    const response = await firstValueFrom(
      this.httpService.get<{ imoveis: any[] }>(this.apiUrlSmartOne, {params}).pipe(
        catchError(error => {
          if (error.response?.status === 404) {
            this.logger.log('Nenhum imóvel encontrado na Smart API (404)');
            return of({ data: { imoveis: [] } });
          }
          throw error;
        })
      )
    );
    
    return response.data.imoveis || [];
  }

  async listarImoveisSmart(
    quantidadeImoveis = 1,
    statusImovelStr?: 'V' | 'L',
    novos?: boolean,
    usados?: boolean,
    tipoImovel?: TipoImovelId,
    destaqueNoBanner?: boolean,
    destaqueNoSite?: boolean,
  ): Promise<ImovelSmartResponseDto[]> {
    try {
      const token = this.configService.get<string>('TOKEN_SMART');
      
      if (!token) {
        throw new Error('TOKEN_SMART não configurado no ambiente');
      }

      // Se não foi especificado filtro de novos/usados, busca ambos e combina os resultados
      if (novos === undefined && usados === undefined) {
        // Busca imóveis usados
        const imoveisUsados = await this.fetchImoveis(token, quantidadeImoveis, statusImovelStr, false, true, tipoImovel);
        
        // Busca imóveis novos
        const imoveisNovos = await this.fetchImoveis(token, quantidadeImoveis, statusImovelStr, true, false, tipoImovel);
        
        // Combina os resultados
        const todosImoveis = [
          ...imoveisNovos.map(imovel => ({
            ...imovel,
            novos: true,
            usados: false
          })),
          ...imoveisUsados.map(imovel => ({
            ...imovel,
            novos: false,
            usados: true
          }))
        ];
        // console.log(todosImoveis);
        // console.log(plainToInstance(
        //   ImovelSmartResponseDto, 
        //   todosImoveis,
        //   { excludeExtraneousValues: true }
        // ));
        // Limita ao número solicitado de imóveis e converte para DTO
        return todosImoveis;
      }

      // Se ambos os filtros forem true, retorna vazio (não faz sentido um imóvel ser novo e usado ao mesmo tempo)
      if (novos === true && usados === true) {
        return [];
      }

      // Se apenas um dos filtros for true, faz a chamada específica
      if (novos === true || usados === false) {
        const imoveisNovos = await this.fetchImoveis(token, quantidadeImoveis, statusImovelStr, true, false);
        return plainToInstance(ImovelSmartResponseDto, imoveisNovos, {
          excludeExtraneousValues: true,
        }).map(imovel => ({
          ...imovel,
          novos: true,
          usados: false
        }));
      }

      if (usados === true || novos === false) {
        const imoveisUsados = await this.fetchImoveis(token, quantidadeImoveis, statusImovelStr, false, true);
        return plainToInstance(ImovelSmartResponseDto, imoveisUsados, {
          excludeExtraneousValues: true,
        }).map(imovel => ({
          ...imovel,
          novos: false,
          usados: true
        }));
      }

      // Se chegou aqui, é porque ambos são false, então retorna vazio
      return []; 
    } catch (error) {
      this.logger.error('Erro ao buscar imóveis na Smart API', error.status, error.stack);
      throw new Error(`Falha ao buscar imóveis: ${error.message}`);
    }
  }

  async findOneSmart(codigoReferenciaImovel: string): Promise<ImovelSmartResponseDto> {
    // http://app.smart.youdigital.com.br/sites/v1/imovel/listarImoveisLista?token=SEU_TOKEN_SMART&codigos=R2-817
    try {

      const token = this.configService.get<string>('TOKEN_SMART');
      
      if (!token) {
        throw new Error('TOKEN_SMART não configurado no ambiente');
      }

      const imoveis = await this.fetchImoveisOne(token, codigoReferenciaImovel);  
      return plainToInstance(ImovelSmartResponseDto, imoveis[0], {
        excludeExtraneousValues: true,
      });
    } catch (error) {
      this.logger.error('Erro ao buscar imóveis na Smart API', error.status, error.stack);
      throw new Error(`Falha ao buscar imóveis: ${error.message}`);
    }
  }
}
