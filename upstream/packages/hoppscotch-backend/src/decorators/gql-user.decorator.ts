import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

/**
 * The authenticated user of a request, for GraphQL resolvers and REST routes
 * alike. Its name says GraphQL because that is where it started, but
 * `/auth/verify-token`, `/auth/refresh`, `/auth/verify/admin` and
 * `/auth/desktop` are REST routes that take it too: there is no GraphQL
 * context to read in those, so the passport user of the HTTP request is
 * returned instead.
 */
export const GqlUser = createParamDecorator(
  (data: unknown, context: ExecutionContext) => {
    if (context.getType<string>() !== 'graphql') {
      return context.switchToHttp().getRequest().user;
    }

    const ctx = GqlExecutionContext.create(context);
    const { req, headers } = ctx.getContext();
    return headers ? headers.user : req.user;
  },
);